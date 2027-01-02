// SPDX-License-Identifier: Apache-2.0
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { ICONS } from './icons';
import {
  CI_CHECK_CATALOG,
  buildActiveProcessList,
  buildPublicIssueUrl,
  buildWorkflowFixInChatPrompt,
  buildWorkspaceDisconnectPatch,
  classifyMissingRequiredCheckError,
  detectProdWifUpgradeOpportunity,
  evaluatePreflightOutcome,
  extractPrePushEnvHint,
  formatActiveDeployPillText,
  getCliInstallCommand,
  groupBranchesForDropdown,
  isGcloudReauthError,
  parseDbPermissionDeniedError,
  parseMissingCloudRunEnvVar,
  recommendDefaultCiChecks,
  resolveAdaptivePublishState,
  resolveCloudConnectionState,
  resolveDeployRows,
  resolveGithubConnectionState,
  resolvePublishButtonState,
  resolvePublishNextAction,
  shouldAutoPollCiRun,
  suggestConventionalPrTitle,
  suggestStageAndProdServices,
  waitForStepStatus,
} from '../server/connection-model.mjs';
import {
  buildFixAllFailurePrompt,
  diagnoseStepFailure,
  formatBoundedFailureLog,
  getStepWhyText,
  resolvePublishPipeline,
  sanitizeCommandOrLog,
} from '../server/publish-pipeline.mjs';
import {
  resolveBranchMentalModel,
  resolveRoleAwareCtaLabel,
} from '../server/release-state-machine.mjs';
import {
  AUX_PANE_TIMEOUT_MS,
  UI_MESSAGE_TIMEOUT_MS,
  UPDATE_CONTEXT_TIMEOUT_MS,
  connectWithRetry,
  formatMcpErrorForToast,
  getToolTimeoutMs,
  isTransientMcpTransportError,
} from './mcp-resilience';
import type {
  BrowseFoldersResult,
  CapturedRuntimeError,
  CloudAccountItem,
  CloudAuthResult,
  CloudProjectItem,
  CloudResourcesResult,
  PipeGravitySnapshot,
  SelectedElementPayload,
} from './types';

const app = new App({ name: 'PipeGravity', version: '0.9.1' }, {});

const AuxPaneResponseSchema = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

const BgMessageResponseSchema = z
  .object({
    isError: z.boolean().optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

type SettingsScope = 'general' | 'github' | 'hosting' | 'quality' | 'help';
type SettingsScopeInput =
  | SettingsScope
  | 'project'
  | 'checks'
  | 'cloud'
  | 'about'
  | 'support'
  | 'settings'
  | 'tools';
type FeedbackKind = 'feature' | 'bug' | 'pr' | 'discussion';

const SETTINGS_SCOPES: readonly SettingsScope[] = [
  'general',
  'github',
  'hosting',
];

const SCOPE_TAGLINES: Record<SettingsScope, string> = {
  general: 'Live preview command, port & fast check',
  github: 'Account, PR conventions, metadata kit & CI-ready skill',
  hosting: 'GitHub Actions deployment workflows & environments',
  quality: 'Automated checks & feature roadmap',
  help: 'Updates, quick guide & plugin support',
};

function normalizeSettingsScope(raw?: string): SettingsScope {
  const k = String(raw || '').toLowerCase();
  if (k === 'github') return 'github';
  if (k === 'hosting' || k === 'cloud') return 'hosting';
  return 'general';
}

function formatFriendlyStackLabel(raw: string): string {
  const k = String(raw || '').toLowerCase();
  const labels: Record<string, string> = {
    vite: 'Vite',
    nextjs: 'Next.js',
    astro: 'Astro',
    sveltekit: 'SvelteKit',
    nuxt: 'Nuxt',
    remix: 'Remix',
    angular: 'Angular',
    static: 'Static HTML',
    starter: 'Starter HTML',
    node: 'Node.js',
    python: 'Python',
    go: 'Go',
    rust: 'Rust',
    php: 'PHP',
  };
  return labels[k] || raw || 'Web App';
}

const STEP0_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'my',
  'our',
  'for',
  'with',
  'and',
  'or',
  'to',
  'in',
  'on',
  'of',
  'create',
  'build',
  'make',
  'design',
  'website',
  'site',
  'web',
  'app',
  'application',
  'page',
  'modern',
  'clean',
  'simple',
  'responsive',
]);

function deriveProjectSlugFromIdea(idea: string): string {
  const words = String(idea || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STEP0_STOP_WORDS.has(w));
  const picked = words.slice(0, 3).join('-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return picked.slice(0, 32);
}

let snapshot: PipeGravitySnapshot | null = null;
let pinnedWorkspace = '';
let loadedWorkspace = '';
let starterIdeaDraft = '';
let userManuallyEditedProjName = false;
let forceStep0TabsWhenMultiIde = false;
let newProjectNameDraft = '';
let newProjectParentDraft = '';
let existingFolderDraft = '';
let cloneRepoUrlDraft = '';
let cloneInFlight = false;
let manualFolderOverlayMode: 'choose' | 'create' | 'clone' | null = null;
let welcomeTab: 'create' | 'open' | 'clone' | null = null;
let folderBrowserTarget: 'open_existing' | 'new_parent' | null = null;
let folderBrowserData: BrowseFoldersResult | null = null;
let folderBrowserLoading = false;
let activeDrawer: 'settings' | null = null;
let publishPopoverOpen = false;
let forceExpandConsole = false;
let dismissedRunConsoleId = '';

// Preview state
let loadedBridgeOrigin = '';
let currentRoute = '/';
let deviceMode: 'desktop' | 'tablet' | 'mobile' = 'desktop';
let landscape = false;
let inspectMode = false;
let previewDarkTheme = true;
let selectedElement: SelectedElementPayload | null = null;
let capturedErrors: CapturedRuntimeError[] = [];
let errorDrawerOpen = false;

// Publish, GitHub & Settings state
let pendingProdAction: 'deploy_prod' | 'rollback_prod' | null = null;
let newBranchDraft = '';
let showNewBranchForm = false;
let showPublishForm = false;
let publishRepoNameDraft = '';
let publishVisibilityDraft: 'private' | 'public' = 'private';
let showRemoteForm = false;
let remoteUrlDraft = '';
let confirmDisconnectRemote = false;
let rebaseConflictFiles: string[] = [];
let fetchingRemotes = false;
let rebasingLatest = false;
let confirmPushMainSettings = false;
let prAssigneeDraft = '';
let prMilestoneDraft = '';
let prMilestonesList: Array<{ number: number; title: string }> = [];
let prMilestonesLoadedFor = '';
let prMetadataDefaultAssignee = '';
let openGithubDetails = new Set<string>();
let leftoverBranches: Array<{
  name: string;
  reason: string;
  lastCommitDate?: string;
  lastCommitSubject?: string;
  hasRemote?: boolean;
}> = [];
let selectedDiscardBranches = new Set<string>();
let confirmBatchDiscard = false;
let ghLoginCode = '';
let ghLoginUrl = '';
let ghLoginPollTimer: number | null = null;
function detectUiPlatform(): 'darwin' | 'win32' | 'linux' {
  const ua = (typeof navigator !== 'undefined' ? navigator.userAgent : '').toLowerCase();
  if (ua.includes('win')) return 'win32';
  if (ua.includes('linux') && !ua.includes('android')) return 'linux';
  return 'darwin';
}
function stopGhLoginPolling() {
  if (ghLoginPollTimer !== null) {
    window.clearInterval(ghLoginPollTimer);
    ghLoginPollTimer = null;
  }
}

async function maybeAutoSyncMergedBranch(): Promise<boolean> {
  if (!snapshot?.git.isRepo || !snapshot.git.remoteUrl) return false;
  if (snapshot.git.remoteHostType && snapshot.git.remoteHostType !== 'github') return false;
  const curBranch = snapshot.git.branch || '';
  const baseBranch = snapshot.stack.baseBranch || snapshot.git.defaultBranch || 'main';
  if (!curBranch || curBranch === baseBranch || curBranch === 'main' || curBranch === 'master') return false;
  if ((snapshot.git.dirtyCount || 0) > 0) return false;
  try {
    const res = await callAppTool('app_sync_merged_branch', {});
    const data = res.structuredContent as
      | (PipeGravitySnapshot & {
          postMergeSync?: {
            ok?: boolean;
            synced?: boolean;
            previousBranch?: string;
            baseBranch?: string;
            deletedBranches?: string[];
          };
        })
      | undefined;
    if (data?.postMergeSync?.synced) {
      applySnapshot(data);
      const del = data.postMergeSync.deletedBranches || [];
      showToast(
        `PR merged — switched to ${data.postMergeSync.baseBranch || baseBranch}${del.length ? ` & removed ${del.join(', ')}` : ''}.`,
      );
      renderSettingsDrawer();
      return true;
    }
  } catch {
    // non-fatal best-effort auto-sync
  }
  return false;
}
let ciStatusCache: {
  workspace: string;
  checkedAt: number;
  headSha: string;
  remoteSha?: string;
  stageRef?: string;
  prodRef?: string;
  stageRemoteSha?: string;
  prodRemoteSha?: string;
  prHeadSha?: string;
  prUrl: string;
  prNumber?: number;
  openPrs?: Array<{
    number: number;
    title: string;
    headRefName: string;
    baseRefName: string;
    headRefOid: string;
    isDraft?: boolean;
    url: string;
    mergeable: string;
    mergeStateStatus?: string;
    passed: number;
    failed: number;
    pending: number;
    total: number;
    state: 'ready' | 'pending' | 'failed' | 'blocked';
    badge: string;
    canMerge: boolean;
    needsUpdate?: boolean;
    reason: string;
  }>;
  staleMergedBranches?: string[];
  ci: {
    ok: boolean;
    ciPassed: boolean;
    passed: number;
    failed: number;
    pending: number;
    total: number;
    failingChecks?: Array<{ name: string; state: string; link: string; kind?: string; hint?: string }>;
    passingChecks?: Array<{ name: string; state: string; link: string }>;
    pendingChecks?: Array<{ name: string; state: string; link: string }>;
    error?: string;
  };
  stageRun: {
    databaseId?: number;
    url?: string;
    status?: string;
    conclusion?: string;
    headSha?: string;
    createdAt?: string;
    activeStepName?: string;
    completedSteps?: number;
    totalSteps?: number;
    stepLines?: string[];
  } | null;
  prodRun: {
    databaseId?: number;
    url?: string;
    status?: string;
    conclusion?: string;
    headSha?: string;
    createdAt?: string;
    activeStepName?: string;
    completedSteps?: number;
    totalSteps?: number;
    stepLines?: string[];
  } | null;
  stageLastSuccessRun?: { databaseId?: number; url?: string; status?: string; conclusion?: string; headSha?: string; createdAt?: string } | null;
  prodLastSuccessRun?: { databaseId?: number; url?: string; status?: string; conclusion?: string; headSha?: string; createdAt?: string } | null;
  stageDeployedSha?: string;
  prodDeployedSha?: string;
  stageValidForHead: boolean;
  gates?: { stage: { allowed: boolean; reason: string }; prod: { allowed: boolean; reason: string } };
  releaseState?: {
    activeGlobalRun: { target: 'stage' | 'prod' | 'ci'; runId: string; url: string; label: string; activeStepName: string } | null;
    role?: 'builder' | 'reviewer' | 'release_owner';
    roleLabel?: string;
    roleReason?: string;
    canDeploy?: boolean;
    canReview?: boolean;
    canAdminRepo?: boolean;
    canAccessHosting?: boolean;
    codeownersMismatch?: boolean;
    codeownersWarning?: string;
    nextAction?: { id: string; label: string; reason: string; blocked: boolean };
    steps: {
      pr?: { status: string; label?: string; badge?: string; reason?: string; runUrl?: string };
      target_ci?: { status: string; label?: string; badge: string; reason: string; runId?: string; runUrl?: string };
      deploy_stage?: { status: string; badge: string; enabled: boolean; primaryCta: string; secondaryCta?: string; reason: string; imageDigest?: string; runId?: string; runUrl?: string };
      deploy_prod?: { status: string; badge: string; enabled: boolean; primaryCta: string; secondaryCta?: string; reason: string; imageDigest?: string };
      rollback_prod?: { status: string; badge: string; enabled: boolean; primaryCta: string; secondaryCta?: string; reason: string; runId?: string; runUrl?: string };
    };
  };
  currentRun?: PipeGravitySnapshot['currentRun'];
  steps?: PipeGravitySnapshot['steps'];
} | null = null;

function applyRecoveredCiRunToSnapshot(
  ciData: {
    currentRun?: PipeGravitySnapshot['currentRun'];
    steps?: PipeGravitySnapshot['steps'];
  } | null | undefined,
): void {
  if (!snapshot || !ciData) return;
  if (ciData.currentRun) {
    snapshot.currentRun = ciData.currentRun;
    dismissedRunConsoleId = '';
  }
  if (ciData.steps && typeof ciData.steps === 'object') {
    snapshot.steps = { ...snapshot.steps, ...ciData.steps };
  }
}
let prePushHookError = '';
let prFeedbackBanner: { kind: 'info' | 'success' | 'error'; message: string; url?: string } | null = null;

function setPrFeedbackFromResult(
  prRes: { ok?: boolean; existing?: boolean; prUrl?: string; error?: string } | undefined,
  baseBranch = 'main',
): void {
  if (prRes?.ok && prRes.prUrl) {
    prFeedbackBanner = {
      kind: 'success',
      message: prRes.existing ? 'Updated existing Pull Request.' : 'Draft PR opened on GitHub.',
      url: prRes.prUrl,
    };
    return;
  }
  const err = String(prRes?.error || '').trim();
  if (/nothing to|already clean|no uncommitted|no commits ahead|no changes|up to date/i.test(err)) {
    prFeedbackBanner = {
      kind: 'info',
      message: `Nothing to PR — your branch is clean and up to date with ${baseBranch}. Make an edit or commit first, then click Run.`,
    };
    return;
  }
  prFeedbackBanner = {
    kind: 'error',
    message: err || 'Could not open Pull Request. Check GitHub auth and branch status.',
  };
}
let pendingPrAction: 'merge' | 'send_pr' | null = null;
let prActionBusy: 'merge' | 'send_pr' | null = null;
let pendingMergePrNumber = '';
let pendingMergePrSha = '';
let pendingPrWorkspace = '';
let pendingProdWorkspace = '';
let pendingPrTitleDraft = '';
let workflowPreflightCache: {
  target: 'stage' | 'prod';
  ok: boolean;
  missingVars: string[];
  missingSecrets: string[];
  settingsUrl: string;
} | null = null;
let ciPollTimer: number | null = null;
let selectedCiChecks = new Set<string>(['lint', 'typecheck', 'test', 'build']);
let selectedCiChecksWorkspace = '';
let activeCiCheckInfoId = '';
let autoStartedPreviewWorkspace = '';
let ciPrefetchedWorkspace = '';

type GhHostingReadinessReport = {
  workspace: string;
  ok?: boolean;
  queryError?: string;
  repoSlug?: string;
  ready?: boolean;
  provider?: string;
  providerLabel?: string;
  projectId?: string;
  region?: string;
  database?: string;
  stageDatabase?: string;
  prodDatabase?: string;
  consoleUrl?: string;
  authMode?: 'oidc' | 'cli' | 'none';
  authModeLabel?: string;
  authStatus?: 'connected' | 'expired' | 'not_connected';
  authStatusLabel?: string;
  authPrincipal?: string;
  authDetail?: string;
  configuredVars?: string[];
  configuredVarEntries?: Array<{ name: string; value: string }>;
  configuredSecrets?: string[];
  usesOidc?: boolean;
  oidcMessage?: string;
  oidcEnvNote?: string;
  usesLegacyKeys?: boolean;
  ciWorkflows?: Array<{ file: string; displayName: string }>;
  hostingWorkflows?: Array<{ file: string; displayName: string; subrole: string }>;
  consistencyNotes?: Array<{ id: string; severity: 'warn' | 'info'; file: string; label: string; detail: string }>;
  defaultedVars?: Array<{ name: string; defaultValue: string }>;
  optionalSecrets?: string[];
  missingVars?: string[];
  missingSecrets?: string[];
  missingEnvs?: string[];
  missingEnvBlocks?: string[];
  gaps?: Array<{ kind: string; label: string; detail: string }>;
};
let ghHostingReadinessCache: GhHostingReadinessReport | null = null;
let ghHostingReadinessLoading = false;
let ghEnsureEnvsBusy = false;
let selectedGhProtectionRules = new Set<string>();
let ghProtectionDirty = new Set<string>();
let selectedGhRequiredChecks = new Set<string>();
let ghRequiredChecksDirty = new Set<string>();
let showHostingEditForm = false;
let confirmHostingDisconnect = false;
let hostingEditBusy = false;

type GhSecurityHygieneReport = {
  workspace: string;
  ok?: boolean;
  unavailable?: boolean;
  healthy?: boolean;
  repoSlug?: string;
  defaultBranch?: string;
  settingsUrl?: string;
  summary?: string;
  rulesetNames?: string[];
  secretScanningStatus?: 'unavailable' | 'active' | 'disabled' | null;
  hasCiSecretScan?: boolean;
  defaults?: {
    squashOnly?: boolean | null;
    autoMergeDisabled?: boolean | null;
    deleteBranchOnMerge?: boolean | null;
    readOnlyActionsToken?: boolean | null;
    blockPrApprovals?: boolean | null;
    strictChecks?: boolean | null;
    linearHistory?: boolean | null;
    dismissStale?: boolean | null;
    threadResolution?: boolean | null;
    requireCodeOwnerReview?: boolean | null;
  };
  requiredCheckCount?: number;
  requiredApprovingReviewCount?: number | null;
  requiredChecks?: string[];
  checks?: Array<{ label: string; ok: boolean; status?: string; detail: string }>;
  findings?: Array<{ severity: 'warning' | 'info'; label: string; detail: string }>;
};
let ghSecurityHygieneCache: GhSecurityHygieneReport | null = null;
let ghSecurityHygieneLoading = false;

async function loadGhSecurityHygiene(force = false) {
  if (!snapshot?.workspace || ghSecurityHygieneLoading) return;
  if (!force && ghSecurityHygieneCache?.workspace === snapshot.workspace) return;
  const targetWs = snapshot.workspace;
  ghSecurityHygieneLoading = true;
  try {
    const res = await callAppTool('app_inspect_gh_security_hygiene', {});
    const data = res.structuredContent as Omit<GhSecurityHygieneReport, 'workspace'> | undefined;
    if (data && snapshot?.workspace === targetWs) {
      ghSecurityHygieneCache = { workspace: targetWs, ...data };
      if (ghProtectionDirty.size === 0 && data.defaults) {
        const nextSet = new Set<string>();
        if (data.defaults.squashOnly === true) nextSet.add('squashOnly');
        if (data.defaults.autoMergeDisabled === true) nextSet.add('disableAutoMerge');
        if (data.defaults.deleteBranchOnMerge === true) nextSet.add('autoDeleteBranches');
        if (data.defaults.readOnlyActionsToken === true) nextSet.add('readOnlyActionsToken');
        if (data.defaults.blockPrApprovals === true) nextSet.add('blockPrApprovals');
        if (data.defaults.strictChecks === true) nextSet.add('strictChecks');
        if (data.defaults.linearHistory === true) nextSet.add('linearHistory');
        if (data.defaults.dismissStale === true) nextSet.add('dismissStale');
        if (data.defaults.threadResolution === true) nextSet.add('threadResolution');
        if (data.defaults.requireCodeOwnerReview === true) nextSet.add('requireCodeOwnerReview');
        if (data.secretScanningStatus === 'active') nextSet.add('secretScanning');
        selectedGhProtectionRules = nextSet;
      }
      if (ghRequiredChecksDirty.size === 0 && Array.isArray(data.requiredChecks)) {
        selectedGhRequiredChecks = new Set(data.requiredChecks);
      }
    }
  } catch (err) {
    if (snapshot?.workspace === targetWs) {
      const msg = err instanceof Error ? err.message : String(err || '');
      const isPermErr = /\b403\b|forbidden|admin|permission/i.test(msg);
      ghSecurityHygieneCache = {
        workspace: targetWs,
        ok: false,
        unavailable: isPermErr,
        summary: isPermErr ? 'Admin-only / unavailable' : 'Unable to refresh (retry)',
        findings: isPermErr
          ? []
          : [
              {
                severity: 'info',
                label: 'Could not read live GitHub protection status',
                detail: msg || 'Reload PipeGravity or click Refresh to retry.',
              },
            ],
      };
    }
  } finally {
    ghSecurityHygieneLoading = false;
    if (activeDrawer === 'settings' && settingsScope === 'github') renderSettingsDrawer();
  }
}

async function loadGhHostingReadiness(force = false) {
  if (!snapshot?.workspace || ghHostingReadinessLoading) return;
  if (!force && ghHostingReadinessCache?.workspace === snapshot.workspace) return;
  const targetWs = snapshot.workspace;
  ghHostingReadinessLoading = true;
  if (activeDrawer === 'settings' && (settingsScope === 'hosting' || settingsScope === 'github')) renderSettingsDrawer();
  try {
    const res = await callAppTool('app_inspect_gh_hosting_readiness', {});
    const data = res.structuredContent as Omit<GhHostingReadinessReport, 'workspace'> | undefined;
    if (data && snapshot?.workspace === targetWs) {
      ghHostingReadinessCache = { workspace: targetWs, ...data };
    }
  } catch (err) {
    if (snapshot?.workspace === targetWs) {
      ghHostingReadinessCache = {
        workspace: targetWs,
        ok: false,
        queryError: err instanceof Error ? err.message : 'Unable to inspect GitHub hosting readiness.',
      };
    }
  } finally {
    ghHostingReadinessLoading = false;
    if (activeDrawer === 'settings' && (settingsScope === 'hosting' || settingsScope === 'github')) renderSettingsDrawer();
  }
}
let failedRunSummaryCache = new Map<string, string>();
let envFixValueDraft = '';
let envFixBusy = false;

let ciPollInFlight = false;
let ciPollConsecutiveErrors = 0;

function stopCiAutoPolling(): void {
  if (ciPollTimer !== null) {
    window.clearTimeout(ciPollTimer);
    ciPollTimer = null;
  }
  ciPollInFlight = false;
  ciPollConsecutiveErrors = 0;
}

async function fetchFailedRunSummaryIfNeeded(
  run: { databaseId?: number; url?: string; conclusion?: string } | null | undefined,
  wfFile: string,
): Promise<void> {
  if (!run?.databaseId || run.conclusion !== 'failure') return;
  const key = String(run.databaseId);
  if (failedRunSummaryCache.has(key)) return;
  failedRunSummaryCache.set(key, '');
  try {
    const res = await callAppTool('app_get_workflow_run_failure', {
      runId: key,
      workflowName: wfFile || 'workflow',
      runUrl: run.url || '',
    });
    const data = res.structuredContent as { ok?: boolean; summary?: string; errorLines?: string[]; stepName?: string } | undefined;
    if (data?.ok && (data.summary || (data.errorLines && data.errorLines.length > 0))) {
      const joined =
        Array.isArray(data.errorLines) && data.errorLines.length > 0
          ? data.errorLines.slice(0, 6).join('\n')
          : data.summary || '';
      const formatted = data.stepName ? `${data.stepName}:\n${joined}` : joined;
      // Never permanently cache a transient "still in progress" message from GitHub.
      if (/is still in progress|logs will be available when it is complete/i.test(formatted)) {
        failedRunSummaryCache.delete(key);
        return;
      }
      failedRunSummaryCache.set(key, formatted);
      if (publishPopoverOpen) renderPublishPopover();
    } else {
      failedRunSummaryCache.delete(key);
    }
  } catch {
    failedRunSummaryCache.delete(key);
  }
}

function setCiStatusCache(
  ws: string,
  ciData: Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'>,
): void {
  if (!ws || !snapshot || snapshot.workspace !== ws) return;
  ciStatusCache = { workspace: ws, checkedAt: Date.now(), ...ciData };
  applyRecoveredCiRunToSnapshot(ciData);
  saveLastRunCache(ws, ciStatusCache);
  syncCiAutoPolling();
}

function saveLastRunCache(ws: string, data: NonNullable<typeof ciStatusCache>): void {
  if (!ws) return;
  try {
    localStorage.setItem(
      `pipegravity:lastRun:${ws}`,
      JSON.stringify({
        stageRun: data.stageRun || null,
        prodRun: data.prodRun || null,
        releaseState: data.releaseState || undefined,
        checkedAt: data.checkedAt || Date.now(),
      }),
    );
  } catch {
    // ignore storage errors in restricted webviews
  }
}

function restoreLastRunCache(ws: string): void {
  if (!ws || (ciStatusCache && ciStatusCache.workspace === ws)) return;
  try {
    const raw = localStorage.getItem(`pipegravity:lastRun:${ws}`);
    if (!raw) return;
    const parsed = JSON.parse(raw) as {
      stageRun?: NonNullable<typeof ciStatusCache>['stageRun'];
      prodRun?: NonNullable<typeof ciStatusCache>['prodRun'];
      releaseState?: NonNullable<typeof ciStatusCache>['releaseState'];
      checkedAt?: number;
    };
    if (parsed.stageRun || parsed.prodRun || parsed.releaseState) {
      ciStatusCache = {
        workspace: ws,
        checkedAt: parsed.checkedAt || 0,
        headSha: '',
        prUrl: '',
        ci: { ok: false, ciPassed: false, passed: 0, failed: 0, pending: 0, total: 0 },
        stageRun: parsed.stageRun || null,
        prodRun: parsed.prodRun || null,
        releaseState: parsed.releaseState,
        stageValidForHead: false,
      };
    }
  } catch {
    // ignore corrupt cache
  }
}

function syncCiAutoPolling(): void {
  if (!publishPopoverOpen || !snapshot || !shouldAutoPollCiRun(ciStatusCache)) {
    stopCiAutoPolling();
    return;
  }
  if (ciPollTimer !== null || ciPollInFlight) return;
  const delayMs =
    ciPollConsecutiveErrors === 0 ? 10_000 : Math.min(40_000, 10_000 * 2 ** ciPollConsecutiveErrors);
  ciPollTimer = window.setTimeout(async () => {
    ciPollTimer = null;
    if (!publishPopoverOpen || !snapshot || ciPollInFlight) {
      if (!publishPopoverOpen || !snapshot) stopCiAutoPolling();
      return;
    }
    const targetWs = snapshot.workspace;
    ciPollInFlight = true;
    try {
      const ciRes = await callAppTool('app_get_ci_status', {});
      const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
      if (ciData && snapshot && snapshot.workspace === targetWs) {
        ciPollConsecutiveErrors = 0;
        setCiStatusCache(targetWs, ciData);
        renderPublishPopover();
        void fetchFailedRunSummaryIfNeeded(ciData.stageRun, snapshot.stack.workflows?.stage?.file || 'stage');
        void fetchFailedRunSummaryIfNeeded(ciData.prodRun, snapshot.stack.workflows?.prod?.file || 'prod');
      }
    } catch {
      ciPollConsecutiveErrors += 1;
      if (ciPollConsecutiveErrors >= 3) {
        stopCiAutoPolling();
        return;
      }
    } finally {
      ciPollInFlight = false;
    }
    if (publishPopoverOpen && snapshot && shouldAutoPollCiRun(ciStatusCache)) {
      syncCiAutoPolling();
    } else {
      stopCiAutoPolling();
    }
  }, delayMs);
}
let ciStatusLoading = false;
let useFastStageDeploy = false;
type PublishStepCardId =
  | 'fast_check'
  | 'full_verify'
  | 'e2e_test'
  | 'deploy_stage'
  | 'deploy_stage_fast'
  | 'stage_e2e'
  | 'deploy_prod';
let publishStageOverrides: Partial<Record<PublishStepCardId, boolean>> = {};
let guidedQueue: string[] = [];
let guidedActiveStep = '';
let guidedCompletedSteps = 0;
let guidedLastRunId = '';
let guidedCompletedMsg = '';
const e2eFailureTracker = new Map<string, { sig: string; count: number; lastRunId: string }>();
let selectedHostingProvider: 'firebase' | 'cloudrun' | 'custom' | null = null;
let gitNameDraft = '';
let gitEmailDraft = '';
let mergeConflictHint = false;
let settingsScope: SettingsScope = 'general';
let feedbackKindDraft: FeedbackKind = 'feature';
let evolvePromptDraft = '';
let proposalPreviewCache: { title: string; body: string } | null = null;
let updateCheckInFlight = false;
let pluginUpdateInFlight = false;
let pluginUpdateInfo: PipeGravitySnapshot['updateInfo'] | null = null;
let activePluginError: { message: string; stack: string; category: string } | null = null;
const dismissedPluginErrorKeys = new Set<string>();
const seenServerDiagFingerprints = new Set<string>();
let initializedServerDiagFingerprints = false;
let widthTipDismissed = false;
let globalModeTipDismissed = false;

// Multi-account Google Cloud discovery state (strictly per-workspace selection)
const COMMON_GCP_REGIONS = [
  'us-west1',
  'us-central1',
  'us-east1',
  'us-west2',
  'europe-west1',
  'europe-west4',
  'asia-east1',
  'asia-northeast1',
];
let cloudAccountsLoaded = false;
let cloudAccountsLoading = false;
let cloudLoginInFlight = false;
let cloudLoginPollToken = 0;
let cloudLoginAuthUrl = '';
let confirmRevokeCloudAccount = '';
let confirmDisconnectCloudApp = false;
let confirmDisconnectGhApp = false;
let confirmRemoveGhAccount = false;
let ghLoginInFlight = false;
let ghLogoutInFlight = false;
let disconnectAlsoClearUrls = false;
let confirmUnbindUrlTarget: '' | 'stage' | 'prod' = '';
let pendingCloudBind: {
  target: 'stage' | 'prod';
  url: string;
  region: string;
  serviceName: string;
  reason: 'duplicate' | 'replace';
  existingUrl: string;
} | null = null;
let showAllCloudRegions = false;
let cloudRevokeInFlight = false;
let cloudProjectsLoading = false;
let cloudProjectsLoadingAccount = '';
let cloudProjectsReqToken = 0;
let cloudCreateProjectInFlight = false;
let showCreateGcpProject = false;
let showManualGcpProject = false;
let showCustomGcpRegion = false;
let newGcpProjectIdDraft = '';
let cloudGcloudInstalled = true;
let cloudAccounts: CloudAccountItem[] = [];
const cloudProjectsByAccount: Record<string, CloudProjectItem[]> = {};
const cloudProjectsAttempted = new Set<string>();
const cloudResourcesByKey: Record<string, CloudResourcesResult> = {};
const cloudResourcesAttempted = new Set<string>();
let cloudResourcesLoadingKey = '';
let cloudResourcesReqToken = 0;
let cloudResourcesError = '';
let cloudResourceBindingInFlight = '';
let cloudSkipServiceLink = false;
type ServiceTraceInfo = {
  service: string;
  cloudSqlInstances: string[];
  databaseName: string;
  runtimeServiceAccount: string;
  imageTag: string;
};
let cloudServiceTraces: Record<string, ServiceTraceInfo> = {};
let cloudTraceLoading = false;
type WifLinkStatus = {
  state: 'unlinked' | 'missing_secrets' | 'linked';
  hasCoreWifVars: boolean;
  repoSlug: string;
  projectId: string;
  region: string;
  deploySa: string;
  wifProvider: string;
  missingVars: string[];
  missingSecrets: string[];
  driftWarnings: string[];
  secretsSettingsUrl: string;
  readError?: string;
  preview?: {
    ok: boolean;
    error?: string;
    repoSlug?: string;
    projectId?: string;
    region?: string;
    oidcCondition: string;
    deploySaName?: string;
    variables: string[];
    items: string[];
    usesJsonKeys: boolean;
    forbiddenRolesExcluded: string[];
  };
};
let wifLinkStatus: WifLinkStatus | null = null;
let wifLinkLoading = false;
let wifLinkWorkspace = '';
let wifShowPreview = false;
let wifConfirmedPreview = false;

async function loadWifLinkStatus(force = false): Promise<void> {
  if (!snapshot?.git.isRepo || !snapshot.git.remoteUrl) return;
  if (snapshot.git.remoteHostType && snapshot.git.remoteHostType !== 'github') return;
  if (!force && wifLinkWorkspace === snapshot.workspace && wifLinkStatus) return;
  if (wifLinkLoading) return;
  wifLinkLoading = true;
  wifLinkWorkspace = snapshot.workspace;
  try {
    const res = await callAppTool('app_check_wif_link_status', {});
    const data = res.structuredContent as (WifLinkStatus & { ok?: boolean }) | undefined;
    if (data && data.state) {
      wifLinkStatus = data;
    }
  } catch {
    // keep prior state on transient failure
  } finally {
    wifLinkLoading = false;
    renderSettingsDrawer();
  }
}
let cloudAuthError = '';
let cloudReauthRequired = false;
let pendingCloudViewRefresh = false;

interface SettingsFormDraft {
  workspace: string;
  projectName: string;
  devCommand: string;
  devPort: number;
  baseBranch: string;
  githubAccount: string;
  stageUrl: string;
  prodUrl: string;
  gcpAccount: string;
  gcpProjectId: string;
  gcpRegion: string;
  stageService: string;
  prodService: string;
  fastCheck: string;
  fullVerify: string;
  e2eTest: string;
  stageE2e: string;
  deployStage: string;
  deployStageFast: string;
  deployProd: string;
  rollbackProd: string;
  gitSync: string;
}
let settingsDraft: SettingsFormDraft | null = null;
const REPORTED_SIGS_KEY = 'pg_reported_issue_sigs_v1';
const autoHealedSignatures = new Set<string>(
  (() => {
    try {
      const raw = window.sessionStorage.getItem(REPORTED_SIGS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  })(),
);
function markSignatureReported(sig: string) {
  autoHealedSignatures.add(sig);
  try {
    window.sessionStorage.setItem(
      REPORTED_SIGS_KEY,
      JSON.stringify(Array.from(autoHealedSignatures).slice(-100)),
    );
  } catch {
    // ignore storage errors in restricted webviews
  }
}
let pollTimer: number | null = null;
let elapsedTimer: number | null = null;
let statusPollInFlight = false;

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM node #${id}`);
  return el;
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDisplayProjectName(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'PipeGravity';
  if (trimmed.toLowerCase() === 'pipegravity') return 'PipeGravity';
  return trimmed;
}

function formatDisplayHost(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  try {
    const u = new URL(clean);
    const pathPart = u.pathname && u.pathname !== '/' ? u.pathname : '';
    return `${u.host}${pathPart}`;
  } catch {
    return clean.replace(/^https?:\/\//i, '');
  }
}

function showToast(msg: string) {
  const toast = $('pg-toast');
  toast.textContent = msg;
  toast.classList.add('visible');
  window.setTimeout(() => {
    toast.classList.remove('visible');
  }, 3600);
}

function buildUpstreamFixPrPrompt(opts: {
  proposal: string;
  diagnosticMessage?: string;
  diagnosticStack?: string;
  kind?: 'bug' | 'pr';
  ghAuthenticated?: boolean;
}): string {
  const repoUrl = snapshot?.upstreamRepoUrl || 'https://github.com/rbaccaro/pipegravity';
  const contribDir = snapshot?.upstreamContribDir || '~/.gemini/config/pipegravity-upstream-src';
  const fw = snapshot?.stack?.framework || 'unknown';
  const canOpenPr = Boolean(opts.ghAuthenticated ?? snapshot?.git?.ghAuthenticated);
  const lines = [
    canOpenPr
      ? `Please diagnose, fix locally for preview, and submit an **agnostic, additive Draft Pull Request** to \`${repoUrl}\` following \`references/self-heal-and-upstream.md\`:`
      : `Please diagnose and fix this PipeGravity plugin issue **locally** in \`${contribDir}\` following \`references/self-heal-and-upstream.md\` (GitHub CLI is not signed in, so skip pushing a PR and summarize the sanitized diff so the user can optionally file a GitHub Issue or sign in later):`,
    `- **Type**: ${opts.kind === 'bug' ? 'Plugin Bug Fix' : 'Plugin Improvement'}`,
    `- **Summary**: ${opts.proposal}`,
    `- **PipeGravity Version**: v0.5.0 (detected framework context: \`${fw}\`)`,
    `- **Upstream Checkout**: \`${contribDir}\``,
  ];
  if (opts.diagnosticMessage) {
    lines.push(`- **Captured Plugin Error**: ${opts.diagnosticMessage.slice(0, 400)}`);
  }
  if (opts.diagnosticStack) {
    lines.push('', '```text', opts.diagnosticStack.slice(0, 1800), '```');
  }
  lines.push(
    '',
    canOpenPr
      ? 'Steps: 1) Keep the fix 100% project-agnostic, zero-runtime-dependency (`node:*` only), `Apache-2.0`, and add a Vitest regression test. 2) Run `npm run verify && npm run check:smoke`. 3) Install locally (`bash scripts/install.sh --archive dist/pipegravity.zip` on macOS/Linux, or `scripts/install.ps1` on Windows) so the user can preview the fix immediately. 4) Push to their fork and open a **Draft PR** on `rbaccaro/pipegravity` with the sanitized root cause & test results in the PR body.'
      : 'Steps: 1) Keep the fix 100% project-agnostic, zero-runtime-dependency (`node:*` only), `Apache-2.0`, and add a Vitest regression test. 2) Run `npm run verify && npm run check:smoke`. 3) Install locally (`bash scripts/install.sh --archive dist/pipegravity.zip` on macOS/Linux, or `scripts/install.ps1` on Windows) so the user is unblocked immediately. 4) Print a short, secret-free summary the user can paste into a GitHub Issue.',
  );
  return lines.join('\n');
}

function renderPluginErrorBanner() {
  const banner = document.getElementById('plugin-error-banner');
  if (!banner) return;
  if (!activePluginError) {
    banner.classList.remove('visible');
    banner.innerHTML = '';
    return;
  }
  const err = activePluginError;
  const allowMsg = canSendMessage();
  const ghAuthed = Boolean(snapshot?.git?.ghAuthenticated);
  banner.classList.add('visible');
  banner.innerHTML = `
    <div class="pg-card-head">
      <span class="pg-pub-stage-title" style="color:var(--pg-danger);">${ICONS.alert}<span>PipeGravity hit a plugin error</span></span>
      <button id="btn-dismiss-plugin-err" class="pg-header-icon-btn" style="width:24px;height:24px;" type="button" aria-label="Dismiss">${ICONS.close}</button>
    </div>
    <div class="pg-subtitle" style="word-break:break-word;font-family:var(--pg-mono);font-size:11px;">${escapeHtml(err.message.slice(0, 220))}</div>
    <div class="pg-actions-row">
      <button id="btn-banner-report-pr" class="pg-btn primary" type="button">${ICONS.sparkles} ${ghAuthed ? 'Fix Locally &amp; Open PR' : 'Fix Locally'}</button>
      <button id="btn-banner-review-about" class="pg-btn" type="button">${ICONS.github} Report Plugin Bug</button>
    </div>
  `;

  document.getElementById('btn-dismiss-plugin-err')?.addEventListener('click', () => {
    dismissedPluginErrorKeys.add(err.message.slice(0, 140));
    activePluginError = null;
    renderPluginErrorBanner();
  });

  document.getElementById('btn-banner-review-about')?.addEventListener('click', () => {
    feedbackKindDraft = 'bug';
    evolvePromptDraft = `PipeGravity plugin runtime error: ${err.message}`;
    activePluginError = null;
    renderPluginErrorBanner();
    openDrawer('settings', 'help');
  });

  document.getElementById('btn-banner-report-pr')?.addEventListener('click', async () => {
    const prompt = buildUpstreamFixPrPrompt({
      kind: 'bug',
      proposal: `Fix PipeGravity plugin runtime error: ${err.message}`,
      diagnosticMessage: err.message,
      diagnosticStack: err.stack,
    });
    dismissedPluginErrorKeys.add(err.message.slice(0, 140));
    activePluginError = null;
    renderPluginErrorBanner();
    if (allowMsg) {
      await sendPromptToAgent(prompt, 'Dispatched agent to fix & open a Draft PR on PipeGravity.', {
        background: true,
      });
    } else {
      await copyTextToClipboard(prompt, 'Copied ready-to-go Fix PR prompt!');
      openDrawer('settings', 'help');
    }
  });
}

function surfacePluginRuntimeError(category: string, message: string, stack = '') {
  const cleanMsg = String(message || 'Unknown plugin error').trim();
  const key = cleanMsg.slice(0, 140);
  if (!cleanMsg || dismissedPluginErrorKeys.has(key)) return;
  activePluginError = { category, message: cleanMsg, stack: String(stack || '') };
  renderPluginErrorBanner();
}

function canSendMessage(): boolean {
  return Boolean(app.getHostCapabilities()?.message);
}

function canUpdateContext(): boolean {
  return Boolean(app.getHostCapabilities()?.updateModelContext);
}

async function copyTextToClipboard(text: string, successMsg = 'Copied to clipboard.') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(successMsg);
      return;
    }
  } catch {
    // fallback below
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    showToast(successMsg);
  } catch {
    showToast(text);
  } finally {
    document.body.removeChild(ta);
  }
}

async function sendPromptToAgent(
  prompt: string,
  toastText: string,
  opts: { background?: boolean } = {},
) {
  if (!canSendMessage()) {
    showToast('Open PipeGravity inside a chat Side Pane to message the agent directly.');
    return;
  }

  const fastCheckCmd = snapshot?.stack?.gates?.fastCheck || '';
  const guidedPrompt = /explicit owner approval/i.test(prompt)
    ? prompt
    : [
        String(prompt || '').trim(),
        '',
        '---',
        '- Read and follow `AGENTS.md` and matching `.agents/skills/*/SKILL.md` before editing.',
        `- ${fastCheckCmd ? `Run \`${fastCheckCmd}\` after editing.` : 'Run the configured fast check after editing.'} Update matching tests/specs when UI copy or dialogs change.`,
        '- **STOP and ask for explicit owner approval** before modifying security approvals, hash-pinned baselines, RLS policies, coverage thresholds, or lint/TS rules.',
      ].join('\n');
  const finalPrompt = /reply in the user'?s.*language/i.test(guidedPrompt)
    ? guidedPrompt
    : `${guidedPrompt}\n\n(Reply in the user's conversation language.)`;

  if (opts.background) {
    try {
      const sendRawRequest = app.request.bind(app) as unknown as (
        request: { method: string; params: Record<string, unknown> },
        resultSchema: typeof BgMessageResponseSchema,
        options?: { timeout?: number },
      ) => Promise<z.infer<typeof BgMessageResponseSchema>>;

      const res = await sendRawRequest(
        {
          method: 'ui/message',
          params: {
            role: 'user',
            content: [{ type: 'text', text: finalPrompt }],
            _meta: {
              'com.google.antigravity/message': {
                target: 'new',
              },
            },
          },
        },
        BgMessageResponseSchema,
        { timeout: UI_MESSAGE_TIMEOUT_MS },
      );
      if (!res?.isError) {
        showToast(toastText);
        return;
      }
    } catch (err) {
      if (isTransientMcpTransportError(err)) {
        // Background message was already dispatched; never resend a duplicate foreground message on timeout
        logSilentDiagnostic(
          'mcp_timeout',
          `Background ui/message timed out: ${err instanceof Error ? err.message : String(err)}`,
        );
        showToast(toastText);
        return;
      }
      // Non-timeout error (e.g. host does not support target:"new") -> fall back cleanly to foreground
    }
  }

  try {
    await app.sendMessage(
      {
        role: 'user',
        content: [{ type: 'text', text: finalPrompt }],
      },
      { timeout: UI_MESSAGE_TIMEOUT_MS },
    );
    showToast(toastText);
  } catch (err) {
    if (isTransientMcpTransportError(err)) {
      logSilentDiagnostic(
        'mcp_timeout',
        `ui/message transport error: ${err instanceof Error ? err.message : String(err)}`,
      );
      showToast(formatMcpErrorForToast(err, toastText));
      return;
    }
    throw err;
  }
}

async function safeUpdateModelContext(
  params: Parameters<typeof app.updateModelContext>[0],
): Promise<boolean> {
  try {
    await app.updateModelContext(params, { timeout: UPDATE_CONTEXT_TIMEOUT_MS });
    return true;
  } catch (err) {
    if (isTransientMcpTransportError(err)) {
      logSilentDiagnostic(
        'mcp_timeout',
        `updateModelContext timed out: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
    throw err;
  }
}

async function callAppTool(
  name: string,
  args: Record<string, unknown> = {},
  opts: { skipWorkspace?: boolean } = {},
) {
  const ws = opts.skipWorkspace ? '' : pinnedWorkspace || snapshot?.workspace || '';
  const mergedArgs = ws && args.workspacePath === undefined ? { workspacePath: ws, ...args } : args;
  const timeout = getToolTimeoutMs(name, mergedArgs);
  try {
    return await app.callServerTool(
      {
        name,
        arguments: mergedArgs,
      },
      { timeout },
    );
  } catch (err) {
    if (isTransientMcpTransportError(err)) {
      if (name !== 'app_log_diagnostic') {
        logSilentDiagnostic(
          'mcp_timeout',
          `${name} timed out after ${timeout}ms: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return {
        isError: true,
        content: [{ type: 'text' as const, text: formatMcpErrorForToast(err) }],
        structuredContent: undefined,
      };
    }
    throw err;
  }
}

function logSilentDiagnostic(category: string, message: string, stack = '') {
  try {
    void callAppTool('app_log_diagnostic', {
      category,
      source: 'ui',
      message: String(message || '').slice(0, 800),
      stack: String(stack || '').slice(0, 1500),
    });
  } catch {
    // Silent diagnostic logger never throws
  }
}

async function requestToggleAuxPane(tabType: 'browserView' | 'fileView', uri: string) {
  const sendExtensionRequest = app.request.bind(app) as unknown as (
    request: { method: string; params: Record<string, unknown> },
    resultSchema: typeof AuxPaneResponseSchema,
    options?: { timeout?: number },
  ) => Promise<z.infer<typeof AuxPaneResponseSchema>>;

  return sendExtensionRequest(
    {
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType, uri },
    },
    AuxPaneResponseSchema,
    { timeout: AUX_PANE_TIMEOUT_MS },
  );
}

async function openUrlOrPane(url: string) {
  if (!url) return;
  const isLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(url);
  if (isLoopback) {
    try {
      const res = await requestToggleAuxPane('browserView', url);
      if (!res?.isError) return;
    } catch {
      // Fall back below
    }
  }
  try {
    const res = await app.openLink({ url });
    if (!res?.isError) return;
  } catch {
    // Fall back below
  }
  try {
    window.open(url, '_blank', 'noopener,noreferrer');
  } catch {
    // no-op
  }
}

async function openWorkspaceFile(fileUri: string) {
  if (!fileUri) return;
  try {
    const res = await requestToggleAuxPane('fileView', fileUri);
    if (!res?.isError) return;
  } catch {
    // Fall back to safe OS text-editor opener below
  }
  const osRes = await callAppTool('app_open_in_os', { mode: 'file', fileUri });
  if (!osRes.isError) {
    showToast('Opened file in your system text editor.');
  } else {
    const errText =
      (osRes.content?.[0] as { text?: string } | undefined)?.text ||
      'Could not open file in editor.';
    showToast(errText);
  }
}

async function revealWorkspaceFolder() {
  const osRes = await callAppTool('app_open_in_os', { mode: 'folder' });
  if (!osRes.isError) {
    showToast('Revealed project folder.');
  } else {
    const errText =
      (osRes.content?.[0] as { text?: string } | undefined)?.text ||
      'Could not reveal folder.';
    showToast(errText);
  }
}

function postToPreviewBridge(payload: Record<string, unknown>) {
  const iframe = $('preview-iframe') as HTMLIFrameElement;
  if (iframe.contentWindow) {
    iframe.contentWindow.postMessage(
      { target: '__pipegravity_bridge__', ...payload },
      '*',
    );
  }
}

function syncNavHighlights() {
  const isCanvasFocused = activeDrawer === null && !publishPopoverOpen;
  const brandBtn = $('tab-btn-preview');
  brandBtn.classList.toggle('active', isCanvasFocused);
  brandBtn.setAttribute('aria-pressed', String(isCanvasFocused));

  const pubBtn = $('btn-publish-cta');
  pubBtn.classList.toggle('active', publishPopoverOpen);
  pubBtn.setAttribute('aria-expanded', String(publishPopoverOpen));

  $('btn-open-settings').classList.toggle('active', activeDrawer === 'settings');
}

function setPublishPopoverOpen(open: boolean) {
  publishPopoverOpen = open;
  if (open) {
    publishStageOverrides = {};
    if (snapshot?.workspace) restoreLastRunCache(snapshot.workspace);
    syncCiAutoPolling();
  } else {
    stopCiAutoPolling();
    pendingPrAction = null;
    pendingPrTitleDraft = '';
    pendingProdAction = null;
  }
  if (open && activeDrawer !== null) {
    openDrawer(null);
  }
  $('publish-popover').classList.toggle('open', publishPopoverOpen);
  syncNavHighlights();
  if (publishPopoverOpen) {
    if (document.activeElement?.tagName === 'IFRAME') {
      (document.activeElement as HTMLElement).blur();
    }
    renderPublishPopover();
    if (snapshot?.git.isRepo && !ciStatusLoading) {
      const wsAtOpen = snapshot.workspace;
      void (async () => {
        try {
          const ciRes = await callAppTool('app_get_ci_status', {});
          const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
          if (ciData && snapshot && snapshot.workspace === wsAtOpen) {
            setCiStatusCache(wsAtOpen, ciData);
            if (publishPopoverOpen) renderPublishPopover();
          }
        } catch {
          // non-fatal background recovery check
        }
      })();
    }
  }
}

function openDrawer(drawer: 'settings' | null, scope?: SettingsScopeInput) {
  activeDrawer = drawer;
  if (drawer !== null) {
    publishPopoverOpen = false;
    $('publish-popover').classList.remove('open');
  }
  if (scope) {
    setSettingsScope(scope);
  }

  $('drawer-backdrop').classList.toggle('open', drawer !== null);
  $('drawer-settings').classList.toggle('open', drawer === 'settings');
  syncNavHighlights();

  if (drawer === 'settings') {
    renderSettingsDrawer();
    if (
      snapshot?.git?.remoteUrl &&
      (ciStatusCache?.workspace !== snapshot.workspace ||
        typeof ciStatusCache?.releaseState?.canAdminRepo !== 'boolean') &&
      !ciStatusLoading
    ) {
      const targetWs = snapshot.workspace;
      ciStatusLoading = true;
      void callAppTool('app_get_ci_status', {})
        .then((ciRes) => {
          const ciData = ciRes.structuredContent as
            | Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'>
            | undefined;
          if (ciData && snapshot?.workspace === targetWs) {
            setCiStatusCache(targetWs, ciData);
            if (activeDrawer === 'settings') renderSettingsDrawer();
            if (publishPopoverOpen) renderPublishPopover();
          }
        })
        .catch(() => {
          // stay fail-closed
        })
        .finally(() => {
          ciStatusLoading = false;
        });
    }
  }
}

function setSettingsScope(rawScope: SettingsScopeInput) {
  captureCurrentSettingsInputs();
  const scope = normalizeSettingsScope(rawScope);
  settingsScope = scope;
  SETTINGS_SCOPES.forEach((s) => {
    const btn = document.getElementById(`scope-tab-${s}`);
    if (btn) {
      const isAct = s === scope;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    }
  });
  const subEl = document.getElementById('drawer-settings-subtitle');
  if (subEl) {
    subEl.textContent = SCOPE_TAGLINES[scope];
  }
  if (activeDrawer === 'settings') {
    renderSettingsDrawer();
  }
}

function applyInitialTabParam(rawTab?: string) {
  if (!rawTab) return;
  if (rawTab === 'preview') {
    openDrawer(null);
    setPublishPopoverOpen(false);
  } else if (rawTab === 'publish' || rawTab === 'ship' || rawTab === 'pipeline') {
    openDrawer(null);
    setPublishPopoverOpen(true);
  } else {
    openDrawer('settings', normalizeSettingsScope(rawTab));
  }
}

function updateGlobalModeTipBanner() {
  const tip = document.getElementById('global-mode-tip');
  if (!tip) return;
  const isUnbound = snapshot?.workspaceState === 'needs_project_folder';
  const shouldShow = Boolean(snapshot && !isUnbound && !globalModeTipDismissed && !canSendMessage());
  tip.classList.toggle('visible', shouldShow);
}

function updateWidthTipBanner() {
  updateGlobalModeTipBanner();
  const tip = document.getElementById('width-tip-bar');
  if (!tip) return;
  const shouldShow = !widthTipDismissed && window.innerWidth > 0 && window.innerWidth < 500;
  tip.classList.toggle('visible', shouldShow);
}

function updateViewportLayout() {
  updateWidthTipBanner();
  const stage = $('preview-stage');
  const frame = $('iframe-frame');
  const dimsBadge = $('viewport-dims');
  const rotateBtn = $('btn-rotate');
  const cycleBtn = $('btn-device-cycle');

  cycleBtn.innerHTML =
    deviceMode === 'desktop'
      ? ICONS.desktop
      : deviceMode === 'tablet'
        ? ICONS.tablet
        : ICONS.mobile;
  cycleBtn.classList.toggle('active', deviceMode !== 'desktop');
  cycleBtn.title =
    deviceMode === 'desktop'
      ? 'Desktop view (click for Tablet)'
      : deviceMode === 'tablet'
        ? 'Tablet view 768×1024 (click for Mobile)'
        : 'Mobile view 390×844 (click for Desktop)';

  if (deviceMode === 'desktop') {
    rotateBtn.style.display = 'none';
    dimsBadge.style.display = 'none';
    frame.classList.remove('framed');
    frame.style.width = '100%';
    frame.style.height = '100%';
    frame.style.transform = 'none';
    return;
  }

  rotateBtn.style.display = 'inline-flex';
  frame.classList.add('framed');

  const baseW = deviceMode === 'tablet' ? 768 : 390;
  const baseH = deviceMode === 'tablet' ? 1024 : 844;
  const targetW = landscape ? baseH : baseW;
  const targetH = landscape ? baseW : baseH;

  const availW = Math.max(200, stage.clientWidth - 20);
  const availH = Math.max(200, stage.clientHeight - 20);
  const scale = Math.min(1, availW / targetW, availH / targetH);

  frame.style.width = `${targetW}px`;
  frame.style.height = `${targetH}px`;
  frame.style.transform = `scale(${scale.toFixed(4)})`;

  dimsBadge.style.display = 'inline-flex';
  dimsBadge.textContent = `${targetW}×${targetH}`;
}

function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null || ms < 0) return '';
  if (ms < 100) return '<0.1s';
  return `${(ms / 1000).toFixed(1)}s`;
}

async function startOrTogglePreview(explicitAction?: 'start' | 'stop' | 'restart') {
  if (!snapshot) return;
  const action = explicitAction || (snapshot.preview.running ? 'stop' : 'start');
  if (action === 'stop' && snapshot.workspace) {
    autoStartedPreviewWorkspace = snapshot.workspace;
  }
  showToast(
    action === 'restart'
      ? 'Restarting preview server…'
      : action === 'start'
        ? 'Starting preview server…'
        : 'Stopping preview server…',
  );
  const res = await callAppTool('app_toggle_preview', { action });
  if (res.structuredContent) {
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot;
    if (action === 'restart' || action === 'start') {
      capturedErrors = [];
      renderErrorsUI();
    }
    applySnapshot(nextSnap);
    if ((action === 'restart' || action === 'start') && nextSnap.preview.running && nextSnap.preview.bridgeUrl) {
      const iframe = $('preview-iframe') as HTMLIFrameElement;
      iframe.src = `${nextSnap.preview.bridgeUrl}${currentRoute}`;
      if (action === 'restart') showToast('Restarted preview server.');
    }
  }
}

function renderPreviewStartupBanner() {
  const banner = $('preview-startup-banner');
  const errText = snapshot?.preview.startupError || '';
  if (
    !snapshot ||
    snapshot.workspaceState === 'needs_project_folder' ||
    snapshot.isPluginRepo ||
    snapshot.preview.running ||
    !errText
  ) {
    banner.classList.remove('visible');
    banner.innerHTML = '';
    return;
  }

  const allowMsg = canSendMessage();
  banner.classList.add('visible');
  banner.innerHTML = `
    <div style="flex:1;min-width:180px;">
      <strong style="color:var(--pg-warning);">Preview needs setup:</strong>
      <span>${escapeHtml(errText.slice(0, 200))}</span>
    </div>
    <div class="pg-actions-row">
      ${
        allowMsg
          ? `<button id="btn-ask-agent-preview" class="pg-pill-btn primary">${ICONS.sparkles} Ask Agent to Set Up</button>`
          : ''
      }
      <button id="btn-open-preview-settings" class="pg-pill-btn">Settings</button>
    </div>
  `;

  document.getElementById('btn-ask-agent-preview')?.addEventListener('click', () => {
    if (!snapshot) return;
    const prompt = [
      `Please set up and start the preview server for \`${snapshot.workspace}\` in PipeGravity:`,
      `- Framework: \`${snapshot.stack.framework}\``,
      `- Command: \`${snapshot.preview.devCommand || '(none)'}\` (port \`${snapshot.preview.devPort}\`)`,
      `- Message: ${errText}`,
      `- Policy: Follow Zero-Dependency Local UI Preview — never spin up Docker or local databases just to run Live Preview; prefer \`dev:preview\`, a pure frontend dev server proxying \`/api\` to Stage/Prod, or a lightweight dev-only middleware stub.`,
    ].join('\n');
    void sendPromptToAgent(prompt, 'Asked agent to set up & start preview.');
  });

  document.getElementById('btn-open-preview-settings')?.addEventListener('click', () => {
    openDrawer('settings', 'general');
  });
}

async function loadFolderBrowser(
  dirPath?: string,
  target: 'open_existing' | 'new_parent' = 'open_existing',
) {
  folderBrowserTarget = target;
  folderBrowserLoading = true;
  renderUnboundProjectOverlay();
  try {
    const res = await callAppTool(
      'app_browse_folders',
      dirPath ? { dirPath } : {},
      { skipWorkspace: true },
    );
    if (!res.isError && res.structuredContent) {
      folderBrowserData = res.structuredContent as unknown as BrowseFoldersResult;
      if (target === 'new_parent' && folderBrowserData.currentDir) {
        newProjectParentDraft = folderBrowserData.currentDir;
      }
    }
  } catch {
    // ignore
  } finally {
    folderBrowserLoading = false;
    renderUnboundProjectOverlay();
  }
}

function renderFolderBrowserWidget(mode: 'open_existing' | 'new_parent'): string {
  if (folderBrowserTarget !== mode) return '';
  if (folderBrowserLoading && !folderBrowserData) {
    return `<div class="pg-subtitle" style="padding:6px 0;">Loading folders…</div>`;
  }
  if (!folderBrowserData) return '';

  const cur = folderBrowserData.currentDir;
  const parent = folderBrowserData.parentDir;
  const entries = folderBrowserData.entries;

  return `
    <div class="pg-folder-browser">
      <div class="pg-folder-browser-head">
        ${
          parent
            ? `<button class="pg-pill-btn" data-browse-nav="${escapeHtml(parent)}" data-browse-mode="${mode}" type="button">↑ Up</button>`
            : ''
        }
        <span class="pg-folder-browser-path" title="${escapeHtml(cur)}">${escapeHtml(cur)}</span>
        ${
          mode === 'new_parent'
            ? `<button class="pg-pill-btn primary" data-pick-parent="${escapeHtml(cur)}" type="button">${ICONS.check} Save Here</button>`
            : folderBrowserData.canSelectAsProject
              ? `<button class="pg-pill-btn primary" data-open-folder="${escapeHtml(cur)}" type="button">Open Current</button>`
              : ''
        }
        <button class="pg-pill-btn" data-close-browser="1" type="button" title="Close browser">${ICONS.close}</button>
      </div>
      <div class="pg-folder-list">
        ${
          entries.length === 0
            ? `<div class="pg-subtitle" style="padding:10px;">No subfolders inside this directory.</div>`
            : entries
                .map(
                  (ent) => `
                  <div class="pg-folder-row">
                    <button class="pg-folder-nav-btn" data-browse-nav="${escapeHtml(ent.path)}" data-browse-mode="${mode}" type="button" title="${escapeHtml(ent.path)}">
                      ${ICONS.folder}
                      <span>${escapeHtml(ent.name)}</span>
                      ${ent.framework ? `<span class="pg-badge">${escapeHtml(ent.framework)}</span>` : ''}
                    </button>
                    ${
                      mode === 'open_existing' && !ent.isPluginRepo
                        ? `<button class="pg-pill-btn ${ent.isProject ? 'primary' : ''}" data-open-folder="${escapeHtml(ent.path)}" type="button">Open</button>`
                        : mode === 'new_parent' && !ent.isProject && !ent.isPluginRepo
                          ? `<button class="pg-pill-btn" data-pick-parent="${escapeHtml(ent.path)}" type="button">Use</button>`
                          : ''
                    }
                  </div>
                `,
                )
                .join('')
        }
      </div>
    </div>
  `;
}

function renderUnboundProjectOverlay() {
  const overlay = $('unbound-project-overlay');
  const centerBar = $('header-center-bar');
  const isUnbound = snapshot?.workspaceState === 'needs_project_folder';
  const showOverlay = Boolean(isUnbound || manualFolderOverlayMode !== null);

  overlay.classList.toggle('visible', showOverlay);
  centerBar.style.visibility = isUnbound ? 'hidden' : 'visible';
  if (!showOverlay || !snapshot) {
    overlay.innerHTML = '';
    return;
  }

  const suggestedParent = snapshot.suggestedParentDir || '';
  const allowMsg = canSendMessage();
  const openIdeProjects = snapshot.openIdeProjects || [];
  const recentProjects = snapshot.recentProjects || [];
  const pickerProjects = openIdeProjects.length > 0 ? openIdeProjects : recentProjects;
  const usingRecentProjects = openIdeProjects.length === 0 && recentProjects.length > 0;
  const showMultiIdePickerOnly =
    Boolean(isUnbound) &&
    pickerProjects.length > 0 &&
    !forceStep0TabsWhenMultiIde &&
    manualFolderOverlayMode === null;

  if (showMultiIdePickerOnly) {
    overlay.innerHTML = `
      <div class="pg-unbound-box" style="max-width:450px;">
        <div class="pg-card" style="padding:18px;gap:12px;">
          <div class="pg-card-head">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="pg-logo-dot" style="width:12px;height:12px;"></span>
              <strong style="font-size:15px;">Welcome to PipeGravity</strong>
            </div>
          </div>
          <div class="pg-subtitle" style="margin-top:-6px;">
            Live preview, visual editing, checks &amp; publishing right beside your chat.
          </div>
          ${
            allowMsg
              ? `<div class="pg-welcome-hero">
                   <button id="btn-ask-chat-folder" class="pg-pub-cta-pill" style="width:100%;" type="button">
                     ${ICONS.sparkles} Sync from Chat
                   </button>
                   <div class="pg-subtitle" style="font-size:11px;text-align:center;">
                     Connect to the app you're working on in this conversation.
                   </div>
                 </div>
                 <div class="pg-welcome-divider">${usingRecentProjects ? 'or pick a recent project' : 'or pick an open app'}</div>`
              : `<div class="pg-subtitle" style="margin-top:-2px;">${usingRecentProjects ? 'Select a project to preview in this window:' : 'Select an open project to preview in this window:'}</div>`
          }
          <div style="display:flex;flex-direction:column;gap:7px;">
            ${pickerProjects
              .map(
                (item) => `
                <div class="pg-folder-row" style="border:1px solid var(--pg-border);border-radius:9px;padding:9px 11px;">
                  <div style="min-width:0;flex:1;">
                    <div style="font-weight:600;font-size:13px;">${escapeHtml(formatDisplayProjectName(item.projectName))}</div>
                    <div class="pg-subtitle" style="font-family:var(--pg-mono);font-size:10.5px;">${escapeHtml(formatShortFolderPath(item.workspace))}</div>
                  </div>
                  <span class="pg-badge">${escapeHtml(formatFriendlyStackLabel(item.framework))}</span>
                  <button class="pg-btn ${allowMsg ? '' : 'primary'}" data-open-folder="${escapeHtml(item.workspace)}" type="button">Open</button>
                </div>`,
              )
              .join('')}
          </div>
          <div style="display:flex;justify-content:flex-start;align-items:center;padding-top:4px;border-top:1px solid var(--pg-border);">
            <button id="btn-step0-more-options" class="pg-pub-link-btn" type="button">+ Start a new app, open another folder, or import GitHub…</button>
          </div>
        </div>
      </div>
    `;

    overlay.querySelectorAll('[data-open-folder]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const chosen = (btn as HTMLElement).dataset.openFolder || '';
        if (chosen) await switchWorkspaceFromUi(chosen);
      });
    });
    document.getElementById('btn-step0-more-options')?.addEventListener('click', () => {
      forceStep0TabsWhenMultiIde = true;
      welcomeTab = null;
      renderUnboundProjectOverlay();
    });
    document.getElementById('btn-ask-chat-folder')?.addEventListener('click', () => {
      void sendPromptToAgent(
        'Please connect PipeGravity to this conversation\'s active workspace folder by calling `open_pipegravity` with `workspacePath`.',
        'Asked chat to connect this window\'s project folder.',
      );
    });
    return;
  }

  const activeTab: 'create' | 'open' | 'clone' | null =
    manualFolderOverlayMode === 'choose'
      ? 'open'
      : manualFolderOverlayMode === 'create'
        ? 'create'
        : manualFolderOverlayMode === 'clone'
          ? 'clone'
          : welcomeTab;
  const showChatSyncHero = Boolean(allowMsg && isUnbound);

  const suggestedParentDirs = Array.from(
    new Set(
      [
        ...(snapshot.recentProjects || []).map((rp) =>
          String(rp.workspace || '').replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+$/, ''),
        ),
        suggestedParent,
      ].filter((d) => Boolean(d && d.trim())),
    ),
  ).slice(0, 3);

  const locationPickerRow = `
    <div class="pg-field-grid" style="gap:6px;">
      <label class="pg-field-label">Save to Folder (Destination) <span style="color:var(--pg-danger,#ef4444);">*</span>
        <div class="pg-actions-row" style="gap:6px;">
          <input id="unbound-parent-dir" class="pg-input mono" style="flex:1;" type="text" placeholder="Paste folder path or pick below…" value="${escapeHtml(newProjectParentDraft)}" />
          <button id="btn-browse-parent" class="pg-btn" type="button">
            ${folderBrowserTarget === 'new_parent' ? 'Hide' : 'Browse…'}
          </button>
        </div>
      </label>
      ${
        suggestedParentDirs.length > 0
          ? `<div class="pg-actions-row" style="gap:5px;">
               ${suggestedParentDirs
                 .map(
                   (dir) =>
                     `<button class="pg-file-chip ${newProjectParentDraft.trim() === dir ? 'active' : ''}" data-pick-parent="${escapeHtml(dir)}" title="Save inside ${escapeHtml(dir)}" type="button">${ICONS.folder}<span>${escapeHtml(formatShortFolderPath(dir))}</span></button>`,
                 )
                 .join('')}
             </div>`
          : ''
      }
      ${renderFolderBrowserWidget('new_parent')}
    </div>
  `;

  overlay.innerHTML = `
    <div class="pg-unbound-box" style="max-width:460px;">
      <div class="pg-card" style="padding:17px;gap:12px;">
        <div class="pg-card-head">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="pg-logo-dot" style="width:12px;height:12px;"></span>
            <strong style="font-size:15px;">${isUnbound ? 'Welcome to PipeGravity' : 'Switch or Create App'}</strong>
          </div>
          ${
            !isUnbound && snapshot.workspace
              ? `<button id="btn-cancel-folder-overlay" class="pg-pub-link-btn" type="button">← Back to Preview</button>`
              : openIdeProjects.length > 0 && forceStep0TabsWhenMultiIde
                ? `<button id="btn-back-multi-ide" class="pg-pub-link-btn" type="button">← Open Apps (${openIdeProjects.length})</button>`
                : ''
          }
        </div>
        <div class="pg-subtitle" style="margin-top:-6px;">
          ${
            activeTab === null || showChatSyncHero
              ? 'Live preview, visual editing, checks &amp; publishing right beside your chat.'
              : activeTab === 'create'
                ? allowMsg
                  ? 'Describe your idea in plain English to create a project and see it live beside chat.'
                  : 'Create a clean app folder with live preview &amp; version history ready.'
                : activeTab === 'clone'
                  ? 'Import any GitHub repository (owner/repo or URL) into a local folder.'
                  : 'Open an existing app folder from your computer.'
          }
        </div>

        ${
          showChatSyncHero
            ? `<div class="pg-welcome-hero">
                 <button id="btn-ask-chat-folder" class="pg-pub-cta-pill" style="width:100%;" type="button">
                   ${ICONS.sparkles} Sync from Chat
                 </button>
                 <div class="pg-subtitle" style="font-size:11px;text-align:center;">
                   Connect to the app you're working on in this conversation and launch Live Preview.
                 </div>
               </div>`
            : ''
        }

        ${
          (snapshot.recentProjects?.length || 0) > 0
            ? `<div style="display:flex;flex-direction:column;gap:6px;">
                 <div class="pg-subtitle" style="font-size:11px;font-weight:600;color:var(--pg-text);">Recent Apps</div>
                 <div class="pg-actions-row">
                   ${(snapshot.recentProjects || [])
                     .slice(0, 4)
                     .map(
                       (rp) =>
                         `<button class="pg-file-chip" data-open-folder="${escapeHtml(rp.workspace)}" title="${escapeHtml(rp.workspace)}" type="button">${ICONS.folder}<span>${escapeHtml(formatDisplayProjectName(rp.projectName))}</span></button>`,
                     )
                     .join('')}
                 </div>
               </div>`
            : ''
        }

        ${
          showChatSyncHero || (snapshot.recentProjects?.length || 0) > 0
            ? `<div class="pg-welcome-divider">or open or start another way</div>`
            : ''
        }

        <div class="pg-choice-pills cols-3" role="tablist" aria-label="Onboarding mode">
          <button class="pg-choice-pill ${activeTab === 'open' ? 'active' : ''}" aria-expanded="${activeTab === 'open' ? 'true' : 'false'}" data-welcome-tab="open" type="button">${ICONS.folder} Open Local</button>
          <button class="pg-choice-pill ${activeTab === 'clone' ? 'active' : ''}" aria-expanded="${activeTab === 'clone' ? 'true' : 'false'}" data-welcome-tab="clone" type="button">${ICONS.github} Clone GitHub</button>
          <button class="pg-choice-pill ${activeTab === 'create' ? 'active' : ''}" aria-expanded="${activeTab === 'create' ? 'true' : 'false'}" data-welcome-tab="create" type="button">${ICONS.sparkles} Start New</button>
        </div>

        ${
          activeTab === null
            ? ''
            : activeTab === 'create'
            ? `
          ${
            allowMsg
              ? `
            <div class="pg-field-grid">
              <label class="pg-field-label">What would you like to build? <span style="opacity:0.7;">(optional)</span>
                <textarea id="unbound-idea-input" class="pg-textarea" style="min-height:58px;" placeholder="e.g. A cozy neighborhood bakery with a menu, photo gallery, and online order form…">${escapeHtml(starterIdeaDraft)}</textarea>
              </label>
            </div>
            <div class="pg-starter-chips" aria-label="Starter ideas">
              <button class="pg-starter-chip" data-starter-chip="Create a modern, responsive landing page with a clear headline, 3 feature highlights, and a call-to-action button." data-starter-slug="landing-showcase" type="button">✨ Landing Page</button>
              <button class="pg-starter-chip" data-starter-chip="Build an interactive web app with sample items, instant search/filter tabs, and a clean responsive layout." data-starter-slug="interactive-app" type="button">🧩 Interactive App</button>
              <button class="pg-starter-chip" data-starter-chip="Create a personal portfolio website with featured projects, an about section, and a contact card." data-starter-slug="personal-portfolio" type="button">📋 Portfolio</button>
            </div>`
              : ''
          }
          <div class="pg-field-grid">
            <label class="pg-field-label">App Name <span style="color:var(--pg-danger,#ef4444);">*</span>
              <input id="unbound-proj-name" class="pg-input" type="text" placeholder="e.g. cozy-bakery" value="${escapeHtml(newProjectNameDraft)}" />
            </label>
          </div>
          ${locationPickerRow}
          <button id="btn-create-unbound-proj" class="${showChatSyncHero ? 'pg-btn primary' : 'pg-pub-cta-pill'}" style="width:100%;justify-content:center;" type="button">
            ${ICONS.sparkles} <span id="step0-create-cta-text">${allowMsg && starterIdeaDraft.trim() ? 'Create & Start Building' : 'Create & Launch Preview'}</span>
          </button>
        `
            : activeTab === 'clone'
              ? `
          <div class="pg-field-grid">
            <label class="pg-field-label">GitHub Repository (Source) <span style="color:var(--pg-danger,#ef4444);">*</span>
              <input id="unbound-clone-url" class="pg-input mono" type="text" placeholder="owner/repo or https://github.com/owner/repo" value="${escapeHtml(cloneRepoUrlDraft)}" />
            </label>
          </div>
          ${locationPickerRow}
          <button id="btn-clone-repo" class="${showChatSyncHero ? 'pg-btn primary' : 'pg-pub-cta-pill'}" style="width:100%;justify-content:center;" ${cloneInFlight ? 'disabled' : ''} type="button">
            ${ICONS.github} ${cloneInFlight ? 'Cloning repository…' : 'Clone &amp; Launch Preview'}
          </button>
        `
              : `
          ${
            openIdeProjects.length > 0
              ? `<div style="display:flex;flex-direction:column;gap:6px;">
                   <div class="pg-subtitle" style="font-weight:600;color:var(--pg-text);">Open in Antigravity</div>
                   ${openIdeProjects
                     .map(
                       (item) => `
                       <div class="pg-folder-row" style="border:1px solid var(--pg-border);border-radius:8px;">
                         <div style="min-width:0;flex:1;">
                           <div style="font-weight:600;font-size:12.5px;">${escapeHtml(formatDisplayProjectName(item.projectName))}</div>
                           <div class="pg-subtitle" style="font-family:var(--pg-mono);font-size:10.5px;">${escapeHtml(formatShortFolderPath(item.workspace))}</div>
                         </div>
                         <span class="pg-badge">${escapeHtml(formatFriendlyStackLabel(item.framework))}</span>
                         <button class="pg-btn primary" data-open-folder="${escapeHtml(item.workspace)}" type="button">Open</button>
                       </div>`,
                     )
                     .join('')}
                 </div>`
              : ''
          }
          <div class="pg-field-grid" style="gap:6px;">
            <label class="pg-field-label">Project Folder (Local) <span style="color:var(--pg-danger,#ef4444);">*</span>
              <div class="pg-actions-row" style="gap:6px;">
                <input id="unbound-existing-dir" class="pg-input mono" style="flex:1;" type="text" placeholder="e.g. ~/Documents/Apps/my-app" value="${escapeHtml(existingFolderDraft)}" />
                <button id="btn-browse-existing" class="pg-btn" type="button">${folderBrowserTarget === 'open_existing' ? 'Hide' : 'Browse…'}</button>
              </div>
            </label>
            ${folderBrowserTarget === 'open_existing' ? renderFolderBrowserWidget('open_existing') : ''}
          </div>
          <button id="btn-open-existing-dir" class="${showChatSyncHero ? 'pg-btn primary' : 'pg-pub-cta-pill'}" style="width:100%;justify-content:center;" type="button">
            ${ICONS.folder} Open &amp; Launch Preview
          </button>
        `
        }

      </div>
    </div>
  `;

  overlay.querySelectorAll('[data-welcome-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const clickedTab = (btn as HTMLElement).dataset.welcomeTab as 'create' | 'open' | 'clone';
      const nextTab =
        manualFolderOverlayMode === null && welcomeTab === clickedTab ? null : clickedTab;
      welcomeTab = nextTab;
      if (manualFolderOverlayMode !== null && nextTab !== null) {
        manualFolderOverlayMode =
          nextTab === 'open' ? 'choose' : nextTab === 'clone' ? 'clone' : 'create';
      }
      folderBrowserTarget = null;
      renderUnboundProjectOverlay();
    });
  });

  const ideaInp = document.getElementById('unbound-idea-input') as HTMLTextAreaElement | null;
  const nameInp = document.getElementById('unbound-proj-name') as HTMLInputElement | null;
  const parentInp = document.getElementById('unbound-parent-dir') as HTMLInputElement | null;
  const existInp = document.getElementById('unbound-existing-dir') as HTMLInputElement | null;
  const cloneInp = document.getElementById('unbound-clone-url') as HTMLInputElement | null;
  const ctaTextEl = document.getElementById('step0-create-cta-text');

  ideaInp?.addEventListener('input', () => {
    starterIdeaDraft = ideaInp.value;
    if (!userManuallyEditedProjName && nameInp) {
      const autoSlug = deriveProjectSlugFromIdea(starterIdeaDraft);
      newProjectNameDraft = autoSlug;
      nameInp.value = autoSlug;
    }
    if (ctaTextEl) {
      ctaTextEl.textContent = starterIdeaDraft.trim()
        ? 'Create & Start Building'
        : 'Create & Launch Preview';
    }
  });

  overlay.querySelectorAll('[data-starter-chip]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const el = chip as HTMLElement;
      const promptText = el.dataset.starterChip || '';
      const slugHint = el.dataset.starterSlug || '';
      starterIdeaDraft = promptText;
      if (ideaInp) ideaInp.value = promptText;
      if (!userManuallyEditedProjName) {
        newProjectNameDraft = slugHint || deriveProjectSlugFromIdea(promptText);
        if (nameInp) nameInp.value = newProjectNameDraft;
      }
      if (ctaTextEl) ctaTextEl.textContent = 'Create & Start Building';
    });
  });

  nameInp?.addEventListener('input', () => {
    newProjectNameDraft = nameInp.value;
    userManuallyEditedProjName = Boolean(nameInp.value.trim());
  });
  parentInp?.addEventListener('input', () => {
    newProjectParentDraft = parentInp.value;
  });
  existInp?.addEventListener('input', () => {
    existingFolderDraft = existInp.value;
  });
  cloneInp?.addEventListener('input', () => {
    cloneRepoUrlDraft = cloneInp.value;
  });

  document.getElementById('btn-cancel-folder-overlay')?.addEventListener('click', () => {
    manualFolderOverlayMode = null;
    folderBrowserTarget = null;
    renderUnboundProjectOverlay();
  });

  document.getElementById('btn-back-multi-ide')?.addEventListener('click', () => {
    forceStep0TabsWhenMultiIde = false;
    renderUnboundProjectOverlay();
  });

  document.getElementById('btn-browse-existing')?.addEventListener('click', () => {
    if (folderBrowserTarget === 'open_existing') {
      folderBrowserTarget = null;
      renderUnboundProjectOverlay();
      return;
    }
    const startDir =
      (existInp?.value ?? existingFolderDraft).trim() ||
      (snapshot?.workspace ? snapshot.workspace.replace(/[\\/][^\\/]+$/, '') : '') ||
      suggestedParent ||
      undefined;
    void loadFolderBrowser(startDir, 'open_existing');
  });

  document.getElementById('btn-browse-parent')?.addEventListener('click', () => {
    if (folderBrowserTarget === 'new_parent') {
      folderBrowserTarget = null;
      renderUnboundProjectOverlay();
      return;
    }
    const startDir = (parentInp?.value ?? newProjectParentDraft).trim() || suggestedParent || undefined;
    void loadFolderBrowser(startDir, 'new_parent');
  });

  overlay.querySelectorAll('[data-close-browser]').forEach((btn) => {
    btn.addEventListener('click', () => {
      folderBrowserTarget = null;
      renderUnboundProjectOverlay();
    });
  });

  overlay.querySelectorAll('[data-browse-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetDir = (btn as HTMLElement).dataset.browseNav || '';
      const mode = ((btn as HTMLElement).dataset.browseMode || 'open_existing') as
        | 'open_existing'
        | 'new_parent';
      if (targetDir) void loadFolderBrowser(targetDir, mode);
    });
  });

  overlay.querySelectorAll('[data-pick-parent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const chosen = (btn as HTMLElement).dataset.pickParent || '';
      if (chosen) {
        newProjectParentDraft = chosen;
        folderBrowserTarget = null;
        renderUnboundProjectOverlay();
        showToast(`Saving inside ${formatShortFolderPath(chosen)}`);
      }
    });
  });

  overlay.querySelectorAll('[data-open-folder]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const chosen = (btn as HTMLElement).dataset.openFolder || '';
      if (chosen) await switchWorkspaceFromUi(chosen);
    });
  });

  document.getElementById('btn-create-unbound-proj')?.addEventListener('click', async () => {
    const ideaText = (ideaInp?.value ?? starterIdeaDraft).trim();
    const rawTypedName = (nameInp?.value ?? newProjectNameDraft).trim();
    const projName =
      rawTypedName || (ideaText ? deriveProjectSlugFromIdea(ideaText) || 'my-new-app' : '');
    const parentDir = (parentInp?.value ?? newProjectParentDraft).trim();
    if (!projName) {
      showToast(
        allowMsg
          ? 'Describe what you want to build or enter an app name (e.g. cozy-bakery).'
          : 'Enter an app name first (e.g. cozy-bakery).',
      );
      (ideaInp || nameInp)?.focus();
      return;
    }
    if (!parentDir) {
      showToast('Choose where to save your app first.');
      void loadFolderBrowser(undefined, 'new_parent');
      return;
    }
    const res = await callAppTool(
      'app_create_project',
      { projectName: projName, parentDir },
      { skipWorkspace: true },
    );
    if (res.isError) {
      const msg =
        (res.content?.[0] as { text?: string } | undefined)?.text ||
        'Could not create project folder.';
      showToast(msg);
      return;
    }
    if (res.structuredContent) {
      const createdSnap = res.structuredContent as unknown as PipeGravitySnapshot;
      const capturedIdea = ideaText;
      starterIdeaDraft = '';
      newProjectNameDraft = '';
      newProjectParentDraft = '';
      userManuallyEditedProjName = false;
      forceStep0TabsWhenMultiIde = false;
      manualFolderOverlayMode = null;
      folderBrowserTarget = null;
      applySnapshot(createdSnap, { allowWorkspaceSwitch: true });
      ensureSettingsDraft(true);
      if (canUpdateContext() && createdSnap.workspace) {
        await safeUpdateModelContext({
          content: [
            {
              type: 'text',
              text: `Active PipeGravity project folder created for this conversation: \`${createdSnap.workspace}\`. Write all project files inside \`${createdSnap.workspace}\`.`,
            },
          ],
        });
      }
      if (canSendMessage() && capturedIdea) {
        await sendPromptToAgent(
          `${capturedIdea}\n\n(Active workspace: \`${createdSnap.workspace}\` — Live Preview is already open right beside chat, so update the app inside \`${createdSnap.workspace}\` so I can preview it live.)`,
          `Created ${formatDisplayProjectName(createdSnap.stack.projectName)} & sent build prompt to chat!`,
        );
      } else {
        showToast(
          canSendMessage()
            ? `Created ${formatDisplayProjectName(createdSnap.stack.projectName)}!`
            : `Created ${formatDisplayProjectName(createdSnap.stack.projectName)} — open ${createdSnap.workspace} in a chat Side Pane to build with AI.`,
        );
      }
    }
  });

  document.getElementById('btn-clone-repo')?.addEventListener('click', async () => {
    const repoUrl = (cloneInp?.value || cloneRepoUrlDraft).trim();
    const parentDir = (parentInp?.value ?? newProjectParentDraft).trim();
    if (!repoUrl) {
      showToast('Paste a GitHub repository first (e.g. owner/repo or https://github.com/owner/repo).');
      cloneInp?.focus();
      return;
    }
    if (!parentDir) {
      showToast('Choose where to save this repository first.');
      void loadFolderBrowser(undefined, 'new_parent');
      return;
    }
    cloneInFlight = true;
    renderUnboundProjectOverlay();
    try {
      const res = await callAppTool(
        'app_clone_repo',
        { repoUrl, parentDir },
        { skipWorkspace: true },
      );
      if (res.isError) {
        const msg =
          (res.content?.[0] as { text?: string } | undefined)?.text ||
          'Could not import repository.';
        showToast(msg);
        return;
      }
      if (res.structuredContent) {
        const clonedSnap = res.structuredContent as unknown as PipeGravitySnapshot;
        cloneRepoUrlDraft = '';
        forceStep0TabsWhenMultiIde = false;
        manualFolderOverlayMode = null;
        folderBrowserTarget = null;
        applySnapshot(clonedSnap, { allowWorkspaceSwitch: true });
        ensureSettingsDraft(true);
        showToast(`Opened ${formatDisplayProjectName(clonedSnap.stack.projectName)}!`);
        if (canUpdateContext() && clonedSnap.workspace) {
          await safeUpdateModelContext({
            content: [
              {
                type: 'text',
                text: `Cloned and connected PipeGravity workspace folder: \`${clonedSnap.workspace}\`.`,
              },
            ],
          });
        }
      }
    } finally {
      cloneInFlight = false;
      renderUnboundProjectOverlay();
    }
  });

  document.getElementById('btn-open-existing-dir')?.addEventListener('click', async () => {
    const target = (existInp?.value || existingFolderDraft).trim();
    if (!target) {
      showToast('Paste a folder path first.');
      return;
    }
    await switchWorkspaceFromUi(target);
  });

  document.getElementById('btn-ask-chat-folder')?.addEventListener('click', () => {
    void sendPromptToAgent(
      'Please connect PipeGravity to this conversation\'s active workspace folder by calling `open_pipegravity` with `workspacePath`.',
      'Asked chat to connect this window\'s project folder.',
    );
  });
}

function doesWorkspaceNeedRepublish(snap: PipeGravitySnapshot): boolean {
  if (!snap.stack.prodUrl) return false;
  const steps = snap.steps || {};
  return (
    steps.deploy_prod?.status === 'stale' ||
    steps.deploy_stage?.status === 'stale' ||
    steps.stage_e2e?.status === 'stale' ||
    steps.full_verify?.status === 'stale' ||
    steps.fast_check?.status === 'stale' ||
    steps.e2e_test?.status === 'stale'
  );
}

function computePublishCtaState(snap: PipeGravitySnapshot): {
  label: string;
  dotClass: 'error' | 'warn' | 'live' | '';
  pendingLinks: string[];
  anyRemoteFailed: boolean;
  needsPreviewFirst: boolean;
  needsRepublish: boolean;
  isRunActive: boolean;
  hasPreviewErr: boolean;
  lastRunFailed: boolean;
} {
  const isRunActive = snap.currentRun?.status === 'running';
  const hasPreviewErr = capturedErrors.length > 0;
  const needsPreviewFirst =
    !snap.isPluginRepo && Boolean(snap.preview.devCommand) && !snap.preview.running;
  const lastRunFailed = snap.currentRun?.status === 'failed';

  const rs = ciStatusCache?.workspace === snap.workspace ? ciStatusCache.releaseState : null;
  const rsStg = rs?.steps?.deploy_stage;
  const rsPrd = rs?.steps?.deploy_prod;
  const rsRbk = rs?.steps?.rollback_prod;
  const pendingLinks: string[] = [];
  if (snap.git.isRepo && (snap.git.dirtyCount > 0 || snap.git.aheadCount > 0)) {
    pendingLinks.push('PR needed');
  }
  if (rsStg?.status === 'idle' && /update/i.test(rsStg.badge || '')) pendingLinks.push('Stage behind');
  if (rsPrd?.status === 'idle' && /update/i.test(rsPrd.badge || '')) pendingLinks.push('Prod behind');
  if (rsStg?.status === 'running') pendingLinks.push('Stage running');
  if (rsPrd?.status === 'running') pendingLinks.push('Prod running');
  if (rsRbk?.status === 'running') pendingLinks.push('Rollback running');
  const anyRemoteFailed = rsStg?.status === 'failed' || rsPrd?.status === 'failed' || rsRbk?.status === 'failed';
  const needsRepublish = doesWorkspaceNeedRepublish(snap);

  const ghC = resolveGithubConnectionState({
    githubAccount: snap.stack.githubAccount || snap.stack.github?.account || '',
    remoteUrl: snap.git.remoteUrl || '',
    baseBranch: snap.stack.baseBranch || 'main',
    ghAuthenticated: Boolean(snap.git.ghAuthenticated),
  });
  const hasStg = Boolean(
    snap.stack.gates.deployStage ||
      snap.stack.gates.deployStageFast ||
      snap.stack.stageUrl ||
      snap.stack.workflows?.stage?.file,
  );
  const hasPrd = Boolean(
    snap.stack.gates.deployProd ||
      snap.stack.prodUrl ||
      snap.stack.gates.rollbackProd ||
      snap.stack.workflows?.prod?.file,
  );
  const adapt = resolveAdaptivePublishState({
    githubConnected: ghC.state === 'connected',
    hasStaging: hasStg,
    hasProduction: hasPrd,
  });
  const ciForWs = ciStatusCache?.workspace === snap.workspace ? ciStatusCache : null;
  const rsPr = rs?.steps?.pr;
  const branchModel = resolveBranchMentalModel({
    isRepo: snap.git.isRepo,
    branch: snap.git.branch,
    baseBranch: snap.stack.baseBranch || snap.git.defaultBranch || 'main',
    dirtyCount: snap.git.dirtyCount,
    aheadCount: snap.git.aheadCount,
    behindCount: snap.git.behindCount,
    baseBehindCount: snap.git.baseBehindCount,
    hasOpenPr: Boolean(ciForWs?.prUrl),
    prNumber:
      ciForWs?.prNumber ??
      ciForWs?.openPrs?.find((p) => p.headRefName === snap.git.branch)?.number ??
      null,
    prMergeable: ciForWs?.prUrl ? (rsPr?.status === 'blocked' ? false : null) : null,
    prStepStatus: rsPr?.status || '',
    canReview: rs?.canReview,
    canDeploy: rs?.canDeploy,
  });
  const stageBehind = Boolean(rsStg?.status === 'idle' && /update/i.test(rsStg.badge || ''));
  const prodBehind = Boolean(rsPrd?.status === 'idle' && /update/i.test(rsPrd.badge || ''));
  const hasAnyLink = Boolean(snap.stack.prodUrl || snap.stack.stageUrl || snap.git.remoteUrl);
  const roleCta = resolveRoleAwareCtaLabel({
    mode: adapt.mode,
    fallbackLabel: adapt.primaryLabel,
    role: rs?.role || '',
    canReview: rs?.canReview,
    canDeploy: rs?.canDeploy,
    rollbackRunning: rsRbk?.status === 'running',
    deployRunning: rsPrd?.status === 'running' || rsStg?.status === 'running',
    hasPreviewError: hasPreviewErr,
    lastRunFailed,
    anyRemoteDeployFailed: anyRemoteFailed,
    hasConflict: branchModel.hasConflict,
    onFeatureBranch: branchModel.onFeatureBranch,
    behindBase: branchModel.behindBase,
    hasLocalEdits: branchModel.hasLocalEdits,
    hasOpenPr: Boolean(ciForWs?.prUrl),
    prPending: Number(ciForWs?.ci?.pending || 0),
    prChecksGreen: Boolean(ciForWs?.prUrl && ciForWs?.ci?.ciPassed),
    stageBehind,
    prodBehind,
    needsRepublish,
    hasAnyLink,
  });

  return {
    label: roleCta.label,
    dotClass: roleCta.dotClass,
    pendingLinks,
    anyRemoteFailed,
    needsPreviewFirst,
    needsRepublish,
    isRunActive,
    hasPreviewErr,
    lastRunFailed,
  };
}

function updatePublishButtonState() {
  if (!snapshot) return;
  const pubDot = $('publish-status-dot');
  const pubLabel = document.getElementById('publish-cta-label');
  const cta = computePublishCtaState(snapshot);

  pubDot.classList.toggle('error', cta.dotClass === 'error');
  pubDot.classList.toggle('warn', cta.dotClass === 'warn');
  pubDot.classList.toggle('live', cta.dotClass === 'live');

  const pubBtnEl = document.getElementById('btn-publish-cta');
  if (pubBtnEl) {
    pubBtnEl.title = cta.pendingLinks.length > 0 ? `Pending: ${cta.pendingLinks.join(' · ')}` : 'Publish & Release';
  }
  if (pubLabel) {
    pubLabel.textContent = cta.label;
  }
}

function renderTopBarAndPreviewState() {
  if (!snapshot) return;
  const isUnbound = snapshot.workspaceState === 'needs_project_folder';
  const displayName = isUnbound
    ? 'New Project'
    : formatDisplayProjectName(snapshot.stack.projectName);
  $('hdr-project').textContent = displayName;
  $('tab-btn-preview').title = snapshot.preview.running
    ? `${displayName} · Live on port ${snapshot.preview.devPort}`
    : snapshot.preview.starting
      ? `${displayName} · Starting preview…`
      : displayName;

  const liveDot = $('preview-live-dot');
  liveDot.classList.toggle('live', snapshot.preview.running);
  liveDot.classList.toggle('warn', Boolean(snapshot.preview.starting && !snapshot.preview.running));

  updatePublishButtonState();

  const hasAttention =
    !snapshot.envDoctor.healthy ||
    Boolean((pluginUpdateInfo || snapshot.updateInfo)?.updateAvailable);
  $('env-warn-dot').style.display = hasAttention ? 'inline-block' : 'none';
  updateGlobalModeTipBanner();

  renderUnboundProjectOverlay();

  const iframe = $('preview-iframe') as HTMLIFrameElement;
  if (
    snapshot.preview.bridgeUrl &&
    (loadedBridgeOrigin !== snapshot.preview.bridgeUrl || loadedWorkspace !== snapshot.workspace)
  ) {
    loadedBridgeOrigin = snapshot.preview.bridgeUrl;
    loadedWorkspace = snapshot.workspace;
    iframe.src = `${snapshot.preview.bridgeUrl}${currentRoute}`;
  }

  renderPreviewStartupBanner();
}

function formatShortFolderPath(fullPath: string): string {
  const normalized = String(fullPath || '').replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `…/${parts.slice(-2).join('/')}`;
}

async function switchWorkspaceFromUi(targetWorkspace: string) {
  const trimmed = String(targetWorkspace || '').trim();
  if (!trimmed) return;
  const res = await callAppTool(
    'app_set_workspace',
    { workspacePath: trimmed },
    { skipWorkspace: true },
  );
  if (res.isError) {
    const errText =
      (res.content?.[0] as { text?: string } | undefined)?.text ||
      'Could not open that project folder.';
    showToast(errText);
    return;
  }
  if (res.structuredContent) {
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot;
    manualFolderOverlayMode = null;
    folderBrowserTarget = null;
    applySnapshot(nextSnap, { allowWorkspaceSwitch: true });
    ensureSettingsDraft(true);
    showToast(`Switched to ${formatDisplayProjectName(nextSnap.stack.projectName)}`);
    if (canUpdateContext() && nextSnap.workspace) {
      await safeUpdateModelContext({
        content: [
          {
            type: 'text',
            text: `Active PipeGravity workspace folder set to \`${nextSnap.workspace}\`.`,
          },
        ],
      });
    }
  }
}

function renderRunConsoleBlock(run: NonNullable<PipeGravitySnapshot['currentRun']>): string {
  const allowMsg = canSendMessage();
  const safeCmd = sanitizeCommandOrLog(run.command || '');
  const safeLog = sanitizeCommandOrLog(run.logTail || '');
  const defaultOpen = run.status === 'running' || run.status === 'failed' || forceExpandConsole;
  const statusIcon =
    run.status === 'passed'
      ? '✓'
      : run.status === 'failed'
        ? '✕'
        : run.status === 'running'
          ? '◌'
          : '○';
  const statusCls =
    run.status === 'passed'
      ? 'success'
      : run.status === 'failed'
        ? 'danger'
        : run.status === 'running'
          ? 'warning'
          : '';
  const durationText = formatDuration((run.finishedAt || Date.now()) - run.startedAt);
  const phaseTimingText =
    run.phases &&
    typeof run.phases.readinessMs === 'number' &&
    typeof run.phases.commandMs === 'number'
      ? `ready ${formatDuration(run.phases.readinessMs)} · run ${formatDuration(run.phases.commandMs)}`
      : '';
  const whyText = getStepWhyText(run.step);

  // Target context badges (never print secret values)
  const ctxBadges: string[] = [];
  if (snapshot?.git?.branch) ctxBadges.push(`branch: ${snapshot.git.branch}`);
  if (run.step === 'git_sync' && (snapshot?.stack?.githubAccount || snapshot?.git?.ghLogin)) {
    ctxBadges.push(`@${snapshot.stack.githubAccount || snapshot.git.ghLogin}`);
  }
  if (
    (run.step === 'deploy_stage' ||
      run.step === 'deploy_stage_fast' ||
      run.step === 'stage_e2e' ||
      run.step === 'deploy_prod' ||
      run.step === 'rollback_prod') &&
    snapshot?.stack?.cloud
  ) {
    const c = snapshot.stack.cloud;
    if (c.gcpProjectId) ctxBadges.push(`gcp: ${c.gcpProjectId}${c.gcpRegion ? ` (${c.gcpRegion})` : ''}`);
  }
  const resolvedTargetUrl =
    run.targetUrl ||
    (run.step === 'stage_e2e' && snapshot?.stack?.stageUrl
      ? snapshot.stack.stageUrl
      : run.step === 'e2e_test' && (snapshot?.preview?.devPort || snapshot?.stack?.devPort)
        ? `http://localhost:${snapshot?.preview?.devPort || snapshot?.stack?.devPort}`
        : '');
  if (resolvedTargetUrl) {
    const displayTarget = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i.test(resolvedTargetUrl)
      ? resolvedTargetUrl
      : formatDisplayHost(resolvedTargetUrl);
    ctxBadges.push(`PLAYWRIGHT_BASE_URL=${displayTarget}`);
  }

  const stageDeployStepForFix =
    snapshot?.stack?.gates?.deployStage
      ? useFastStageDeploy && snapshot.stack.gates.deployStageFast
        ? 'deploy_stage_fast'
        : 'deploy_stage'
      : snapshot?.stack?.gates?.deployStageFast
        ? 'deploy_stage_fast'
        : '';

  const diagnosis =
    run.status === 'failed'
      ? diagnoseStepFailure(safeLog, {
          step: run.step,
          command: safeCmd,
          targetUrl: resolvedTargetUrl,
          baseBranch: snapshot?.stack?.baseBranch || '',
        })
      : null;

  // Detect repeated identical e2e_test failures (e.g. a broken remote Preview backend loop)
  // so non-technical users always get a clear one-click "Deploy Fix to Preview" action.
  let isRepeatedE2eLoop = false;
  if (run.status === 'failed' && run.step === 'e2e_test') {
    const wsKey = snapshot?.workspace || '__default__';
    const sig = (diagnosis?.highlight || safeLog.slice(-240)).trim().slice(0, 180);
    const prev = e2eFailureTracker.get(wsKey);
    if (prev && prev.lastRunId === run.runId) {
      isRepeatedE2eLoop = prev.count >= 2;
    } else if (prev && prev.sig === sig && sig) {
      const nextCount = prev.count + 1;
      e2eFailureTracker.set(wsKey, { sig, count: nextCount, lastRunId: run.runId || '' });
      isRepeatedE2eLoop = nextCount >= 2;
    } else {
      e2eFailureTracker.set(wsKey, { sig, count: 1, lastRunId: run.runId || '' });
    }
  } else if (run.status === 'passed' && run.step === 'e2e_test') {
    e2eFailureTracker.delete(snapshot?.workspace || '__default__');
  }
  const showDeployFixBtn =
    run.status === 'failed' &&
    run.step === 'e2e_test' &&
    Boolean(stageDeployStepForFix) &&
    Boolean(diagnosis?.suggestDeployStageFirst || isRepeatedE2eLoop);
  const visibleLog =
    safeLog.trim() ||
    (run.status === 'failed'
      ? `(No stdout/stderr captured · exit code ${run.exitCode ?? 'non-zero'})`
      : run.status === 'passed'
        ? `(Command completed with no output · exit code ${run.exitCode ?? 0})`
        : run.status === 'running'
          ? '(Waiting for command output…)'
          : '(Run stopped)');

  const rawLogOpen = run.status !== 'failed';

  return `
    <details class="pg-console pg-step-accordion" ${defaultOpen ? 'open' : ''}>
      <summary class="pg-console-head" aria-expanded="${defaultOpen ? 'true' : 'false'}">
        <span id="console-title" style="display:inline-flex;align-items:center;gap:6px;flex:1 1 120px;min-width:0;">
          <span class="pg-badge ${statusCls}" style="font-size:10.5px;flex-shrink:0;">${statusIcon} ${escapeHtml(run.status === 'passed' ? 'Passed' : run.status === 'failed' ? 'Failed' : run.status === 'running' ? 'Running' : 'Stopped')}</span>
          <strong style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(run.label)}</strong>
        </span>
        <div class="pg-actions-row" style="flex-shrink:0;gap:5px;">
          <span id="console-timer" class="pg-badge" role="status" aria-live="polite" ${phaseTimingText ? `title="${escapeHtml(phaseTimingText)}"` : ''}>${escapeHtml(durationText)}</span>
          ${
            run.status === 'running'
              ? `<button id="btn-stop-run" class="pg-pill-btn danger-soft" type="button">Stop</button>`
              : `<button id="btn-hide-log" class="pg-pill-btn" type="button">Hide</button>`
          }
        </div>
      </summary>
      <div class="pg-step-accordion-body">
        ${
          run.stageHealthIssue && !run.stageHealthIssue.ok && stageDeployStepForFix
            ? `<div class="pg-diag-banner" role="status" style="border-color:var(--pg-warning,#f59e0b);">
                 <div style="font-weight:600;font-size:11.5px;color:var(--pg-warning,#f59e0b);">${ICONS.alert} Preview Server Needs an Update</div>
                 <div class="pg-subtitle" style="font-size:11px;color:var(--pg-text);">Your live Preview server is unhealthy or running an older version (${escapeHtml(run.stageHealthIssue.reason || `HTTP ${run.stageHealthIssue.status || 0}`)}).</div>
                 <div class="pg-actions-row" style="margin-top:4px;">
                   <button class="pg-btn primary" type="button" data-deploy-stage-card="${stageDeployStepForFix}">${ICONS.cloud} Update Preview Server</button>
                 </div>
               </div>`
            : ''
        }
        ${
          run.postDeployHealth
            ? `<div class="pg-actions-row" style="gap:6px;flex-wrap:wrap;">
                 <span class="pg-badge ${run.postDeployHealth.ok ? 'success' : 'warning'}">${run.postDeployHealth.ok ? 'Live &amp; Healthy' : 'Deployed, health check failed'}</span>
                 ${run.postDeployHealth.reason && !run.postDeployHealth.ok ? `<span class="pg-subtitle" style="font-size:10.5px;">${escapeHtml(run.postDeployHealth.reason)}</span>` : ''}
               </div>`
            : ''
        }
        ${
          diagnosis
            ? `<div class="pg-diag-banner" role="alert">
                 <div style="font-weight:600;font-size:11.5px;color:var(--pg-danger);">${ICONS.alert} ${escapeHtml(diagnosis.title)}</div>
                 ${diagnosis.category === 'check_failed' && diagnosis.highlight ? '' : `<div class="pg-subtitle" style="font-size:11px;color:var(--pg-text);">${escapeHtml(diagnosis.explanation)}</div>`}
                 ${
                   diagnosis.highlight
                     ? `<pre class="pg-console-pre" style="max-height:84px;margin:4px 0;padding:6px 8px;border-color:var(--pg-danger);font-size:10.5px;">${escapeHtml(diagnosis.highlight)}</pre>`
                     : ''
                 }
                 <div class="pg-subtitle" style="font-size:11px;"><strong>Suggested fix:</strong> ${escapeHtml(showDeployFixBtn && !diagnosis.suggestDeployStageFirst ? 'Your live Preview server still has an older version. Click "Deploy Fix to Preview" to update it, then re-check.' : diagnosis.suggestion)}</div>
                 <div class="pg-actions-row" style="gap:5px;flex-wrap:wrap;margin-top:4px;">
                   ${
                     diagnosis.category === 'format_failed' &&
                     snapshot?.stack?.prettier?.formatScript
                       ? `<button id="btn-format-fix" class="pg-pill-btn primary" type="button" title="Run ${escapeHtml(snapshot.stack.prettier.formatScript)}">${ICONS.sparkles} Format &amp; Fix</button>`
                       : ''
                   }
                   ${
                     allowMsg
                       ? `<button id="btn-send-failure" class="pg-pill-btn primary" type="button">${ICONS.sparkles} Fix in Chat</button>`
                       : ''
                   }
                   ${
                     !['deploy_stage', 'deploy_stage_fast', 'deploy_prod', 'rollback_prod'].includes(run.step)
                       ? `<button id="btn-rerun-step" class="pg-pill-btn" type="button" title="Re-run ${escapeHtml(run.label)}">${ICONS.reload} Re-run</button>`
                       : ''
                   }
                   ${
                     allowMsg
                       ? `<button id="btn-quiet-failure" class="pg-pill-btn" type="button" title="Fix quietly in background">${ICONS.zap}</button>`
                       : ''
                   }
                 </div>
               </div>`
            : `<div class="pg-subtitle" style="font-size:11px;">${escapeHtml(whyText)}</div>`
        }
        ${
          ctxBadges.length > 0
            ? `<div class="pg-actions-row" style="gap:4px;flex-wrap:wrap;">${ctxBadges
                .map((b) => `<span class="pg-badge mono" style="font-size:10px;">${escapeHtml(b)}</span>`)
                .join('')}</div>`
            : ''
        }
        <details class="pg-raw-log" ${rawLogOpen ? 'open' : ''}>
          <summary>Full output log</summary>
          <pre id="console-pre" class="pg-console-pre" role="log" aria-live="polite">${escapeHtml(visibleLog)}</pre>
        </details>
      </div>
    </details>
  `;
}

function bindRunConsoleListeners(rootEl: HTMLElement) {
  rootEl.querySelectorAll('.pg-step-accordion').forEach((det) => {
    det.addEventListener('toggle', () => {
      const sum = det.querySelector('summary');
      if (sum) sum.setAttribute('aria-expanded', (det as HTMLDetailsElement).open ? 'true' : 'false');
    });
  });

  rootEl.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const cmd = (btn as HTMLElement).dataset.copyCmd || '';
      if (cmd) void copyTextToClipboard(cmd, 'Copied command.');
    });
  });

  rootEl.querySelector('#btn-stop-run')?.addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const btn = ev.currentTarget as HTMLButtonElement | null;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Stopping…';
    }
    guidedQueue = [];
    guidedActiveStep = '';
    const res = await callAppTool('app_cancel_run');
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    const textMsg = (res as { content?: Array<{ text?: string }> }).content?.[0]?.text || '';
    if (textMsg) showToast(textMsg);
    if (snapshot?.git.isRepo) {
      try {
        const ciRes = await callAppTool('app_get_ci_status', {});
        const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
        if (ciData && snapshot) {
          setCiStatusCache(snapshot.workspace, ciData);
        }
      } catch {
        // non-fatal refresh
      }
    }
    if (publishPopoverOpen) renderPublishPopover();
  });
  rootEl.querySelector('#btn-format-fix')?.addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const res = await callAppTool('app_run_format_fix');
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
  });
  rootEl.querySelectorAll('[data-deploy-stage-card]').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const el = ev.currentTarget as HTMLElement | null;
      const targetStep = el?.dataset.deployStep || el?.dataset.deployStageCard;
      if (!targetStep) return;
      guidedQueue = [];
      guidedActiveStep = '';
      setPublishPopoverOpen(true);
      void triggerStep(targetStep, false);
    });
  });
  rootEl.querySelector('#btn-rerun-step')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const r = snapshot?.currentRun;
    if (!r) return;
    if (r.step === 'deploy_prod' || r.step === 'rollback_prod') {
      if (r.step === 'deploy_prod' && snapshot) {
        const pipe = resolvePublishPipeline(snapshot, { useFastStageDeploy });
        if (pipe.preflight.configured && pipe.preflight.status !== 'passed') {
          showToast('Pass Preflight steps first.');
          return;
        }
        if (pipe.staging.configured && pipe.staging.status !== 'passed') {
          showToast('Pass Staging steps first.');
          return;
        }
      }
      pendingProdAction = r.step;
      publishStageOverrides.deploy_prod = true;
      setPublishPopoverOpen(true);
      return;
    }
    void triggerStep(r.step, false);
  });
  rootEl.querySelector('#btn-hide-log')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    forceExpandConsole = false;
    dismissedRunConsoleId = snapshot?.currentRun?.runId || '';
    if (publishPopoverOpen) renderPublishPopover();
    if (activeDrawer === 'settings') renderSettingsDrawer();
  });

  const sendRunFailure = async (background: boolean) => {
    if (!snapshot?.currentRun) return;
    const r = snapshot.currentRun;
    const safeCmd = sanitizeCommandOrLog(r.command || '');
    const resolvedTarget =
      r.targetUrl ||
      (r.step === 'stage_e2e' && snapshot.stack?.stageUrl
        ? snapshot.stack.stageUrl
        : r.step === 'e2e_test' && (snapshot.preview?.devPort || snapshot.stack?.devPort)
          ? `http://localhost:${snapshot.preview?.devPort || snapshot.stack?.devPort}`
          : '');
    const prompt = buildFixAllFailurePrompt({
      workspace: snapshot.workspace,
      step: r.step,
      label: r.label,
      exitCode: r.exitCode,
      command: safeCmd,
      targetUrl: resolvedTarget,
      baseBranch: snapshot.stack.baseBranch || '',
      rawLog: r.logTail || '',
    });
    await sendPromptToAgent(
      prompt,
      background ? 'Dispatched quiet background fix.' : 'Sent failure diagnosis & log to Antigravity chat.',
      { background },
    );
  };

  rootEl.querySelector('#btn-send-failure')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    void sendRunFailure(false);
  });
  rootEl.querySelector('#btn-quiet-failure')?.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    void sendRunFailure(true);
  });

  const pre = rootEl.querySelector('#console-pre');
  if (pre) pre.scrollTop = pre.scrollHeight;
}

/* Stage-Gated Top-Right Publish / Republish Popover */
function renderPublishPopover() {
  const pop = $('publish-popover');
  pop.classList.toggle('open', publishPopoverOpen);
  if (!publishPopoverOpen || !snapshot) return;

  const { gates, stageUrl, prodUrl } = snapshot.stack;
  const g = snapshot.git;
  const run = snapshot.currentRun;
  const isRunning = run?.status === 'running';
  const allowMsg = canSendMessage();
  const hasPreviewErrors = capturedErrors.length > 0;
  const needsPreviewFirst =
    !snapshot.isPluginRepo && Boolean(snapshot.preview.devCommand) && !snapshot.preview.running;
  const releaseBlocked = hasPreviewErrors || needsPreviewFirst;
  const hasStage = Boolean(gates.deployStage || gates.deployStageFast || stageUrl || snapshot.stack.workflows?.stage?.file);
  const hasProd = Boolean(gates.deployProd || prodUrl || gates.rollbackProd || snapshot.stack.workflows?.prod?.file);
  const ghConn = resolveGithubConnectionState({
    githubAccount: snapshot.stack.githubAccount || snapshot.stack.github?.account || '',
    remoteUrl: g.remoteUrl || '',
    baseBranch: snapshot.stack.baseBranch || 'main',
    ghAuthenticated: Boolean(g.ghAuthenticated),
  });
  const adaptive = resolveAdaptivePublishState({
    githubConnected: ghConn.state === 'connected',
    hasStaging: hasStage,
    hasProduction: hasProd,
  });
  const hasAnyCloud = hasStage || hasProd;
  const dirtyOrUnpushed = g.isRepo && (g.dirtyCount > 0 || g.aheadCount > 0);
  const ctaState = computePublishCtaState(snapshot);

  const publishSteps = new Set([
    'fast_check',
    'full_verify',
    'e2e_test',
    'git_sync',
    'pr',
    'stage_e2e',
    'deploy_stage',
    'deploy_stage_fast',
    'deploy_prod',
    'rollback_prod',
  ]);
  const showPublishRunLog =
    Boolean(run) &&
    publishSteps.has(run?.step || '') &&
    (run?.status === 'running' || run?.runId !== dismissedRunConsoleId);

  const rsNextReason =
    ciStatusCache && ciStatusCache.workspace === snapshot.workspace
      ? String(ciStatusCache.releaseState?.nextAction?.reason || '').trim()
      : '';
  const rsRole = ciStatusCache?.workspace === snapshot.workspace ? ciStatusCache.releaseState : null;
  const branchModel = resolveBranchMentalModel({
    isRepo: g.isRepo,
    branch: g.branch,
    baseBranch: snapshot.stack.baseBranch || g.defaultBranch || 'main',
    dirtyCount: g.dirtyCount,
    aheadCount: g.aheadCount,
    behindCount: g.behindCount,
    baseBehindCount: g.baseBehindCount,
    hasOpenPr: Boolean(ciStatusCache?.workspace === snapshot.workspace && ciStatusCache?.prUrl),
    prNumber:
      ciStatusCache?.workspace === snapshot.workspace
        ? ciStatusCache?.prNumber ??
          ciStatusCache?.openPrs?.find((p) => p.headRefName === g.branch)?.number ??
          null
        : null,
    prMergeable:
      ciStatusCache?.workspace === snapshot.workspace && ciStatusCache?.prUrl
        ? rsRole?.steps?.pr?.status === 'blocked'
          ? false
          : null
        : null,
    prStepStatus: rsRole?.steps?.pr?.status || '',
    canReview: rsRole?.canReview,
    canDeploy: rsRole?.canDeploy,
  });
  const statusLine = hasPreviewErrors
    ? `Fix ${capturedErrors.length} preview error${capturedErrors.length === 1 ? '' : 's'} before releasing`
    : needsPreviewFirst
      ? 'Start Live Preview & inspect changes before PR or deploy'
      : branchModel.subtitle
        ? branchModel.subtitle
        : dirtyOrUnpushed
          ? `${g.dirtyCount > 0 ? `${g.dirtyCount} edited` : ''}${g.dirtyCount > 0 && g.aheadCount > 0 ? ' · ' : ''}${g.aheadCount > 0 ? `${g.aheadCount} unpushed` : ''} on ${g.branch}`
          : rsRole && !rsRole.canDeploy
            ? `On ${g.branch} · deploys handled by Release Owner`
            : rsNextReason
              ? rsNextReason
              : g.isRepo
                ? `Ready on branch ${g.branch}`
                : 'Ready in local workspace';

  pop.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:2px;">
      <div class="pg-card-head">
        <div style="display:flex;align-items:center;gap:6px;min-width:0;">
          <span class="pg-dot ${ctaState.dotClass}"></span>
          <strong style="font-size:14.5px;">${escapeHtml(ctaState.label)}</strong>
          ${
            ciStatusCache && ciStatusCache.workspace === snapshot.workspace && ciStatusCache.releaseState?.roleLabel
              ? `<span class="pg-badge ${ciStatusCache.releaseState.role === 'release_owner' ? 'success' : ''}" style="font-size:9.5px;" title="${escapeHtml(ciStatusCache.releaseState.roleReason || '')}">${escapeHtml(ciStatusCache.releaseState.roleLabel)}</span>`
              : ''
          }
        </div>
        <div style="display:flex;align-items:center;gap:4px;">
          ${g.isRepo ? `<button id="pub-sync-gh-status" class="pg-header-icon-btn" type="button" ${ciStatusLoading ? 'disabled' : ''} title="${ciStatusLoading ? 'Syncing GitHub & local status…' : 'Sync live GitHub PRs, CI checks, and deploy status'}" aria-label="Sync GitHub status">${ICONS.reload}</button>` : ''}
          <button id="pub-open-cloud-settings" class="pg-header-icon-btn" type="button" title="Manage publish settings" aria-label="Manage publish settings">${ICONS.settings}</button>
        </div>
      </div>
    </div>

    ${
      hasPreviewErrors
        ? `
      <div class="pg-pub-blocker">
        <div class="pg-pub-stage-head">
          <span class="pg-pub-stage-title" style="color:var(--pg-danger);">${ICONS.alert}<span>Fix preview error${capturedErrors.length === 1 ? '' : 's'} (${capturedErrors.length})</span></span>
        </div>
        <div class="pg-subtitle">Resolve runtime issues in Live Preview before opening a PR or deploying.</div>
        <div class="pg-actions-row">
          <button id="pub-view-errors" class="pg-btn" type="button">View Issues</button>
          <button id="pub-clear-recheck" class="pg-btn" type="button">${ICONS.reload} Clear &amp; Recheck</button>
          ${
            allowMsg
              ? `<button id="pub-fix-errors-chat" class="pg-btn primary" type="button">${ICONS.sparkles} Fix in Chat</button>`
              : ''
          }
        </div>
      </div>`
        : needsPreviewFirst
          ? `
      <div class="pg-pub-preview-gate">
        <div class="pg-pub-stage-head">
          <span class="pg-pub-stage-title" style="color:var(--pg-warning);">${ICONS.play}<span>Preview your changes first</span></span>
        </div>
        <div class="pg-subtitle">Start Live Preview to verify your app has zero runtime errors before opening a PR or publishing.</div>
        <div class="pg-actions-row">
          <button id="pub-start-preview" class="pg-btn primary" type="button">${ICONS.play} Start Live Preview</button>
        </div>
      </div>`
          : ''
    }

    ${
      !releaseBlocked
        ? (() => {
            const ciForWs = ciStatusCache && ciStatusCache.workspace === snapshot.workspace ? ciStatusCache : null;
            const hasBranchPr = Boolean(ciForWs?.prUrl);
            const ciPassed = hasBranchPr && Boolean(ciForWs?.ci.ciPassed);
            const stageValid = Boolean(ciForWs?.stageValidForHead);
            const stageWf = snapshot.stack.workflows?.stage?.file || '';
            const prodWf = snapshot.stack.workflows?.prod?.file || '';
            const ciBadge = ciStatusLoading
              ? '<span class="pg-badge warning">Checking…</span>'
              : hasBranchPr && ciPassed
                ? '<span class="pg-badge success">Passing</span>'
                : hasBranchPr && ciForWs && ciForWs.ci.failed > 0
                  ? '<span class="pg-badge danger">Failed</span>'
                  : hasBranchPr && ciForWs && ciForWs.ci.pending > 0
                    ? '<span class="pg-badge warning">Pending</span>'
                    : g.dirtyCount === 0 && g.aheadCount === 0
                      ? '<span class="pg-badge success">✓ Synced</span>'
                      : '<span class="pg-badge warning">Changes to PR</span>';
            const failingChecks = hasBranchPr ? ciForWs?.ci.failingChecks || [] : [];
            const failingHtml = failingChecks.length > 0
              ? `<div style="display:flex;flex-direction:column;gap:4px;padding:4px 4px 6px;">
                  ${failingChecks
                    .map(
                      (c) => `<div style="display:flex;align-items:center;gap:6px;font-size:10.5px;">
                        <span class="pg-badge ${c.kind === 'aggregator' ? 'warning' : 'danger'}">${escapeHtml(c.kind === 'baseline' ? 'Baseline' : c.kind === 'aggregator' ? 'Gate' : 'Fail')}</span>
                        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(c.hint || c.name)}">${escapeHtml(c.name)}</span>
                        ${c.link ? `<button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(c.link)}">Log ↗</button>` : ''}
                        ${allowMsg ? `<button class="pg-pub-link-btn" type="button" data-inspect-ci-check="${escapeHtml(c.name)}" data-inspect-ci-link="${escapeHtml(c.link || '')}">Inspect in Chat</button>` : ''}
                      </div>`,
                    )
                    .join('')}
                </div>`
              : '';
            const prePushHint = prePushHookError ? extractPrePushEnvHint(prePushHookError) : null;
            const prePushHtml = prePushHookError
              ? `<div class="pg-diag-banner" role="alert" style="margin:4px 0;">
                  <div style="font-size:11px;font-weight:600;color:var(--pg-danger);">Push blocked by this repo's local pre-push hook</div>
                  <div class="pg-subtitle" style="font-size:10.5px;margin:2px 0 4px;">This repository requires an explicit opt-in before pushing from PipeGravity.</div>
                  <div class="pg-subtitle" style="font-size:10px;white-space:pre-wrap;margin:0 0 6px;opacity:0.85;">${escapeHtml(
                    prePushHookError
                      .split(/\r?\n/)
                      .filter((l) => !/^error:\s*failed to push some refs/i.test(l.trim()))
                      .join('\n')
                      .trim() || prePushHookError,
                  )}</div>
                  <div class="pg-actions-row" style="gap:6px;flex-wrap:wrap;">
                    ${
                      prePushHint
                        ? `<button id="btn-enable-push-env-hint" class="pg-btn primary" type="button" data-push-env-key="${escapeHtml(prePushHint.key)}" data-push-env-val="${escapeHtml(prePushHint.value)}" style="height:24px;font-size:11px;" title="Saves ${escapeHtml(prePushHint.pair)} for this workspace only">Allow &amp; Push</button>`
                        : `<button id="btn-open-push-env-settings" class="pg-btn" type="button" style="height:24px;font-size:11px;">Settings →</button>`
                    }
                  </div>
                </div>`
              : '';
            const preflightHtml =
              workflowPreflightCache && !workflowPreflightCache.ok
                ? `<div class="pg-diag-banner" role="alert" style="margin:4px 0;">
                    <div style="font-size:11px;font-weight:600;color:var(--pg-warning);">Missing GitHub Actions config (${escapeHtml(workflowPreflightCache.target)})</div>
                    <div class="pg-subtitle" style="font-size:10.5px;">Names only — add these in GitHub Settings → Secrets and variables → Actions:</div>
                    <div style="font-size:10.5px;margin:2px 0 4px;">
                      ${workflowPreflightCache.missingVars.map((v) => `<span class="pg-badge warning">var: ${escapeHtml(v)}</span>`).join(' ')}
                      ${workflowPreflightCache.missingSecrets.map((s) => `<span class="pg-badge danger">secret: ${escapeHtml(s)}</span>`).join(' ')}
                    </div>
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      ${workflowPreflightCache.settingsUrl ? `<button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(workflowPreflightCache.settingsUrl)}">Open GitHub Secrets &amp; Variables ↗</button>` : ''}
                      <button id="btn-preflight-recheck" class="pg-pub-link-btn" type="button">↻ Re-check</button>
                    </div>
                  </div>`
                : '';
            const deployRows = resolveDeployRows({
              stageWf,
              prodWf,
              gates,
              steps: snapshot.steps,
              gateResult: ciForWs?.gates || null,
              releaseState: ciForWs?.releaseState || null,
            });
            const nextAction =
              ciForWs?.releaseState?.nextAction ||
              resolvePublishNextAction({
                githubConnected: ghConn.state === 'connected',
                hasOpenPr: Boolean(ciForWs?.prUrl),
                prChecksGreen: ciPassed,
                hasDirtyOrAhead: dirtyOrUnpushed,
                stageLinked: Boolean(deployRows.stageRow),
                stageAllowed: Boolean(deployRows.stageRow?.allowed),
                stageDone: stageValid,
                stageReason: deployRows.stageRow?.reason || '',
                prodLinked: Boolean(deployRows.prodRow),
                prodAllowed: Boolean(deployRows.prodRow?.allowed),
                prodDone: Boolean(prodUrl && snapshot.steps.deploy_prod?.status === 'passed'),
                prodReason: deployRows.prodRow?.reason || '',
              });
            const isShowingPrCi = Boolean(ciForWs?.prUrl);
            const activeProcesses = buildActiveProcessList({
              baseBranch: isShowingPrCi
                ? 'PR'
                : snapshot.stack.baseBranch || snapshot.git.defaultBranch || 'main',
              baseSha: isShowingPrCi
                ? ciForWs?.prHeadSha || ''
                : ciForWs?.stageRemoteSha || ciForWs?.remoteSha || '',
              ciDone: (ciForWs?.ci?.passed || 0) + (ciForWs?.ci?.failed || 0),
              ciTotal: ciForWs?.ci?.total || 0,
              ciRunning: ciForWs?.ci?.pending || 0,
              ciUrl: ciForWs?.prUrl || '',
              stageRun: ciForWs?.stageRun || null,
              prodRun: ciForWs?.prodRun || null,
              wifRunning: false,
            });
            const inProgressHtml =
              activeProcesses.length > 0
                ? `<div class="pg-pub-health-strip" role="status" style="flex-direction:column;align-items:stretch;gap:4px;margin-bottom:4px;">
                    <div style="font-size:10.5px;font-weight:600;color:var(--pg-warning);">In Progress (${activeProcesses.length})</div>
                    ${activeProcesses
                      .map(
                        (p) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:10.5px;">
                          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><strong>${escapeHtml(p.label)}</strong> · ${escapeHtml(p.progress)}</span>
                          ${p.url ? `<button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(p.url)}" style="font-size:10px;flex-shrink:0;">Live ↗</button>` : ''}
                        </div>`,
                      )
                      .join('')}
                  </div>`
                : '';
            const nextActionHtml =
              inProgressHtml +
              (nextAction.reason && nextAction.reason !== statusLine
                ? `<div class="pg-subtitle" style="font-size:10.5px;margin-bottom:4px;">${escapeHtml(nextAction.reason)}</div>`
                : '');
            const renderRunMetaStrip = (
              run: {
                databaseId?: number;
                url?: string;
                status?: string;
                conclusion?: string;
                createdAt?: string;
                updatedAt?: string;
                activeStepName?: string;
              } | null | undefined,
              wfFile: string,
              target: 'stage' | 'prod',
              extraInlineHtml = '',
              hideInlineError = false,
            ): string => {
              if (!run?.url && !run?.status && !extraInlineHtml) return '';
              const isActive = Boolean(run?.status && run.status.toLowerCase() !== 'completed');
              const statusText =
                run?.conclusion === 'failure'
                  ? 'Failed'
                  : run?.conclusion === 'success'
                    ? 'Passed'
                    : isActive
                      ? formatActiveDeployPillText(run)
                      : run?.status || '';
              let elapsed = '';
              if (run?.createdAt) {
                const sec = Math.max(0, Math.floor((Date.now() - Date.parse(run.createdAt)) / 1000));
                if (Number.isFinite(sec)) {
                  elapsed = isActive
                    ? sec < 60
                      ? `${sec}s`
                      : `${Math.floor(sec / 60)}m ${sec % 60}s`
                    : sec < 60
                      ? `${sec}s ago`
                      : sec < 3600
                        ? `${Math.floor(sec / 60)}m ago`
                        : sec < 86400
                          ? `${Math.floor(sec / 3600)}h ago`
                          : `${Math.floor(sec / 86400)}d ago`;
                }
              }
              const cachedErr = run?.conclusion === 'failure' && run?.databaseId ? failedRunSummaryCache.get(String(run.databaseId)) || '' : '';
              const activeCiPending = Boolean(ciForWs?.ci && ciForWs.ci.pending > 0);
              const firstPendingCheck = ciForWs?.ci?.pendingChecks?.[0];
              const missingCheckClass = cachedErr
                ? classifyMissingRequiredCheckError(cachedErr, {
                    baseBranch: snapshot?.stack.baseBranch || 'main',
                    headSha: ciForWs?.headSha || '',
                    activeCiRun: activeCiPending
                      ? { status: 'in_progress', url: firstPendingCheck?.link || ciForWs?.prUrl || '' }
                      : null,
                  })
                : { matched: false, classification: 'other' as const, checkName: '', title: '', message: '', actionLabel: '', runUrl: '' };
              const missingEnv = cachedErr ? parseMissingCloudRunEnvVar(cachedErr) : { found: false, varName: '', isSecret: false, reason: '' };
              const dbPermErr = cachedErr ? parseDbPermissionDeniedError(cachedErr) : { matched: false, kind: '', target: '', code: '' };
              const reauthNeeded = Boolean(cachedErr && isGcloudReauthError(cachedErr));
              const svcName = target === 'prod' ? (snapshot?.stack.cloud?.prodService || '') : (snapshot?.stack.cloud?.stageService || '');
              const projId = snapshot?.stack.cloud?.gcpProjectId || '';
              const reg = snapshot?.stack.cloud?.gcpRegion || '';
              const isFailedRun = run?.conclusion === 'failure';
              const envLabel = target === 'prod'
                ? isFailedRun
                  ? 'Last Prod failed'
                  : 'Last Prod deploy'
                : isFailedRun
                  ? 'Last Stage failed'
                  : 'Last Stage deploy';
              const wfFileBase = wfFile ? String(wfFile).split('/').pop() || wfFile : '';
              const wfRepoMatch = String(g.remoteUrl || '').match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
              const wfPageUrl =
                wfRepoMatch && /\.ya?ml$/i.test(wfFileBase)
                  ? `https://github.com/${wfRepoMatch[1]}/${wfRepoMatch[2]}/actions/workflows/${encodeURIComponent(wfFileBase)}`
                  : '';
              const metaLinkUrl = isActive ? run?.url || wfPageUrl : wfPageUrl || run?.url || '';
              return `<div style="display:flex;flex-direction:column;gap:4px;padding:2px 4px 4px;font-size:10.5px;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  ${statusText ? `<span class="pg-subtitle" style="font-size:10px;">${escapeHtml(missingCheckClass.classification === 'waiting_for_ci' ? 'Waiting for CI' : isActive ? statusText : `${envLabel}${elapsed ? ` · ${elapsed}` : ''}`)}</span>` : ''}
                  ${metaLinkUrl ? `<button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(metaLinkUrl)}">${isActive ? 'Live run ↗' : 'Workflow ↗'}</button>` : ''}
                  ${
                    !hideInlineError && run?.conclusion === 'failure' && run?.databaseId && missingCheckClass.classification !== 'waiting_for_ci'
                      ? `<button class="pg-pub-link-btn" type="button" data-fix-workflow-run="${escapeHtml(String(run.databaseId))}" data-fix-workflow-name="${escapeHtml(wfFile)}" data-fix-workflow-url="${escapeHtml(run.url || '')}">Fix in Chat</button>`
                      : ''
                  }
                  ${extraInlineHtml}
                </div>
                ${
                  hideInlineError
                    ? ''
                    : missingCheckClass.matched
                      ? `<div class="pg-confirm-box" style="margin-top:2px;gap:4px;">
                           <span><strong>${escapeHtml(missingCheckClass.title)}</strong></span>
                           <span class="pg-subtitle" style="font-size:10px;">${escapeHtml(missingCheckClass.message)}</span>
                           ${missingCheckClass.runUrl ? `<button class="pg-btn" type="button" data-open-url="${escapeHtml(missingCheckClass.runUrl)}" style="align-self:flex-start;height:24px;font-size:10.5px;">${escapeHtml(missingCheckClass.actionLabel)} ↗</button>` : ''}
                         </div>`
                      : cachedErr
                        ? `<div class="pg-subtitle" style="font-size:10px;color:var(--pg-danger);word-break:break-word;white-space:pre-line;">${escapeHtml(cachedErr)}</div>`
                        : ''
                }
                ${
                  reauthNeeded
                    ? `<div class="pg-confirm-box" style="margin-top:2px;">
                         <span><strong>Google Cloud session expired</strong> — reconnect without using a terminal.</span>
                         <button class="pg-btn primary" type="button" data-open-cloud-settings="1" style="align-self:flex-start;">Reconnect Google Cloud</button>
                       </div>`
                    : dbPermErr.matched && run?.databaseId
                      ? `<div class="pg-confirm-box" style="margin-top:2px;gap:4px;">
                           <span><strong>Database permission missing (${escapeHtml(dbPermErr.code)})</strong> — IAM/deploy user cannot access ${escapeHtml(dbPermErr.kind)} <code class="mono">${escapeHtml(dbPermErr.target)}</code>.</span>
                           <button class="pg-btn primary" type="button" data-fix-db-grant="${escapeHtml(String(run.databaseId))}" data-db-grant-kind="${escapeHtml(dbPermErr.kind)}" data-db-grant-target="${escapeHtml(dbPermErr.target)}" data-db-grant-url="${escapeHtml(run.url || '')}" data-db-grant-wf="${escapeHtml(wfFile)}" style="align-self:flex-start;height:26px;font-size:11px;">Fix DB Grant in Chat</button>
                         </div>`
                      : missingEnv.found && missingEnv.isSecret
                      ? `<div class="pg-subtitle" style="font-size:10px;color:var(--pg-warning);">${escapeHtml(missingEnv.reason)}</div>`
                      : missingEnv.found && !missingEnv.isSecret && svcName && projId && reg
                        ? `<div class="pg-confirm-box" style="margin-top:2px;gap:5px;">
                             <span>Missing non-secret env var <strong class="mono">${escapeHtml(missingEnv.varName)}</strong> on <code class="mono">${escapeHtml(svcName)}</code> (${escapeHtml(projId)} · ${escapeHtml(reg)}):</span>
                             <input class="pg-input mono" type="text" data-env-fix-input="${escapeHtml(missingEnv.varName)}" placeholder="Enter value for ${escapeHtml(missingEnv.varName)}" value="${escapeHtml(envFixValueDraft)}" style="height:26px;font-size:11px;" />
                             <button class="pg-btn primary" type="button" data-apply-env-fix="${escapeHtml(missingEnv.varName)}" data-env-fix-service="${escapeHtml(svcName)}" data-env-fix-project="${escapeHtml(projId)}" data-env-fix-region="${escapeHtml(reg)}" data-env-fix-target="${target}" ${envFixBusy ? 'disabled' : ''} style="align-self:flex-start;height:26px;font-size:11px;">${envFixBusy ? 'Updating…' : 'Set on Service'}</button>
                           </div>`
                        : ''
                }
              </div>`;
            };
            const renderDeployRowsHtml = () => {
              const stageElapsedSec = ciForWs?.stageRun?.createdAt
                ? Math.max(0, Math.floor((Date.now() - Date.parse(ciForWs.stageRun.createdAt)) / 1000))
                : 0;
              const prodElapsedSec = ciForWs?.prodRun?.createdAt
                ? Math.max(0, Math.floor((Date.now() - Date.parse(ciForWs.prodRun.createdAt)) / 1000))
                : 0;
              const stageRunning = Boolean(
                ciForWs?.stageRun?.status && ciForWs.stageRun.status.toLowerCase() !== 'completed',
              );
              const prodRunning = Boolean(
                ciForWs?.prodRun?.status && ciForWs.prodRun.status.toLowerCase() !== 'completed',
              );
              const stageBtnState = deployRows.stageRow
                ? resolvePublishButtonState({
                    stepLabel: 'Run',
                    runningLabel: 'Deploying…',
                    allowed: deployRows.stageRow.allowed,
                    blockedReason: deployRows.stageRow.reason,
                    running: stageRunning,
                    elapsedSec: stageElapsedSec,
                    otherStepRunning: prodRunning || isRunning,
                    otherStepLabel: prodRunning ? 'Production deploy' : 'current step',
                    succeeded: stageValid,
                    succeededSha: ciForWs?.stageRun?.headSha || '',
                    failed: ciForWs?.stageRun?.conclusion === 'failure',
                    errorReason:
                      (ciForWs?.stageRun?.databaseId
                        ? failedRunSummaryCache.get(String(ciForWs.stageRun.databaseId))
                        : '') || '',
                    runUrl: ciForWs?.stageRun?.url || '',
                  })
                : null;
              const prodBtnState = deployRows.prodRow
                ? resolvePublishButtonState({
                    stepLabel: 'Run',
                    runningLabel: 'Deploying…',
                    allowed: deployRows.prodRow.allowed,
                    blockedReason: deployRows.prodRow.reason,
                    running: prodRunning,
                    elapsedSec: prodElapsedSec,
                    otherStepRunning: stageRunning || isRunning,
                    otherStepLabel: stageRunning ? 'Staging deploy' : 'current step',
                    succeeded: ciForWs?.prodRun?.conclusion === 'success',
                    succeededSha: ciForWs?.prodRun?.headSha || '',
                    failed: ciForWs?.prodRun?.conclusion === 'failure',
                    errorReason:
                      (ciForWs?.prodRun?.databaseId
                        ? failedRunSummaryCache.get(String(ciForWs.prodRun.databaseId))
                        : '') || '',
                    runUrl: ciForWs?.prodRun?.url || '',
                  })
                : null;
              const stepBadgeClass = (st: string | undefined, badgeText = '') => {
                if (st === 'up_to_date' || st === 'passed' || st === 'succeeded') return 'success';
                if (st === 'failed') return 'danger';
                if (st === 'running' || st === 'waiting') return 'warning';
                if (st === 'idle') return /update/i.test(badgeText) ? 'warning' : '';
                if (st === 'blocked') {
                  if (/unverified|unknown|waiting/i.test(badgeText)) return 'warning';
                  return '';
                }
                return '';
              };

              const logForStage = Boolean(
                showPublishRunLog && run && ['deploy_stage', 'deploy_stage_fast', 'stage_e2e'].includes(run.step),
              );
              const logForProd = Boolean(
                showPublishRunLog && run && ['deploy_prod', 'rollback_prod'].includes(run.step),
              );
              const rsStage = ciForWs?.releaseState?.steps?.deploy_stage;
              const rsProd = ciForWs?.releaseState?.steps?.deploy_prod;
              const stageUpToDate = rsStage?.status === 'up_to_date';
              const prodUpToDate = rsProd?.status === 'up_to_date';
              const stageFailed = ciForWs?.stageRun?.conclusion === 'failure' || rsStage?.status === 'failed';
              const prodFailed = ciForWs?.prodRun?.conclusion === 'failure' || rsProd?.status === 'failed';
              const stageIsCurrent = nextAction.id === 'deploy_stage';
              const prodIsCurrent = nextAction.id === 'promote_prod' || nextAction.id === 'deploy_prod';
              const stageOpen = Boolean(logForStage || stageRunning || stageFailed);
              const prodOpen = Boolean(logForProd || prodRunning || prodFailed);
              // Strict per-environment footers (shared by both workflow & local branches — never leak Staging runs or stale failures into Up to Date!)
              const stageFooterRun = stageRunning
                ? ciForWs?.stageRun
                : stageUpToDate
                  ? (ciForWs?.stageLastSuccessRun ?? null)
                  : (ciForWs?.stageLastSuccessRun ?? (ciForWs?.stageRun?.conclusion === 'failure' ? ciForWs.stageRun : null));
              const prodFooterRun = prodRunning
                ? ciForWs?.prodRun
                : prodUpToDate
                  ? (ciForWs?.prodLastSuccessRun ?? null)
                  : (ciForWs?.prodLastSuccessRun ?? (ciForWs?.prodRun?.conclusion === 'failure' ? ciForWs.prodRun : null));
              const stageHtml = deployRows.stageRow
                ? deployRows.stageRow.mode === 'workflow'
                  ? `<details class="pg-pub-stage ${stageIsCurrent ? 'is-current' : ''}" ${stageOpen ? 'open' : ''}>
                      <summary class="pg-pub-stage-header-row" style="cursor:pointer;list-style:none;">
                        <span class="pg-pub-stage-title" style="flex:1;min-width:0;">${ICONS.cloud}<span>Deploy to Staging</span></span>
                        <span class="pg-badge ${ciStatusLoading ? 'warning' : stageUpToDate ? 'success' : stageRunning ? 'warning' : stepBadgeClass(rsStage?.status || stageBtnState?.state, rsStage?.badge || stageBtnState?.badge || '')}">${escapeHtml(ciStatusLoading ? 'Checking…' : stageUpToDate ? 'Up to Date' : stageRunning ? 'Running' : rsStage?.badge || stageBtnState?.badge || 'Locked')}</span>
                      </summary>
                      <div style="display:flex;flex-direction:column;gap:4px;padding:6px 4px 2px;border-top:1px solid var(--pg-border);margin-top:4px;">
                        ${rsStage?.reason || stageBtnState?.reason ? `<div class="pg-subtitle" style="font-size:10px;${stageFailed ? 'color:var(--pg-danger);' : ''}">${escapeHtml(rsStage?.reason || stageBtnState?.reason || '')}${rsStage?.badge === 'Waiting for CI' && rsStage?.runUrl ? ` <button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(rsStage.runUrl)}">Live CI ↗</button>` : ''}${rsStage?.secondaryCta === 'Fix in Chat' && rsStage?.runId ? ` <button class="pg-pub-link-btn" type="button" data-fix-workflow-run="${escapeHtml(rsStage.runId)}" data-fix-workflow-name="${escapeHtml(ciForWs?.releaseState?.steps?.target_ci?.label || deployRows.stageRow.workflowFile)}" data-fix-workflow-url="${escapeHtml(rsStage.runUrl || '')}">Fix in Chat</button>` : ''}</div>` : ''}
                        ${renderRunMetaStrip(stageFooterRun, deployRows.stageRow.workflowFile, 'stage', '', logForStage)}
                        ${logForStage && run ? renderRunConsoleBlock(run) : ''}
                      </div>
                    </details>`
                  : (() => {
                      const localStagePassed =
                        snapshot?.steps.deploy_stage?.status === 'passed' ||
                        snapshot?.steps.deploy_stage_fast?.status === 'passed';
                      const useRsStage = Boolean(rsStage);
                      const isStageSynced = useRsStage ? stageUpToDate : localStagePassed && !stageRunning;
                      const stageBadge = stageRunning
                        ? `<span class="pg-badge warning">Running</span>`
                        : isStageSynced
                          ? `<span class="pg-badge success">${escapeHtml(rsStage?.badge || 'Up to Date')}</span>`
                          : useRsStage && !rsStage!.enabled
                            ? `<span class="pg-badge warning">${escapeHtml(rsStage!.badge || 'Locked')}</span>`
                            : `<span class="pg-badge success">Ready</span>`;
                      const stageReason = stageRunning
                        ? rsStage?.reason || ''
                        : rsStage?.reason || (localStagePassed ? 'Staging deploy already passed for this run.' : 'Run Deploy to Staging from GitHub Actions.');
                      return `<details class="pg-pub-stage ${stageIsCurrent ? 'is-current' : ''}" ${stageOpen ? 'open' : ''}>
                        <summary class="pg-pub-stage-header-row" style="cursor:pointer;list-style:none;">
                          <span class="pg-pub-stage-title" style="flex:1;min-width:0;">${ICONS.cloud}<span>Deploy to Staging</span></span>
                          ${stageBadge}
                        </summary>
                        <div style="display:flex;flex-direction:column;gap:4px;padding:6px 4px 2px;border-top:1px solid var(--pg-border);margin-top:4px;">
                          ${stageReason ? `<div class="pg-subtitle" style="font-size:10px;">${escapeHtml(stageReason)}</div>` : ''}
                          ${renderRunMetaStrip(stageFooterRun, ciForWs?.stageRef || 'stage', 'stage', '', logForStage)}
                          ${logForStage && run ? renderRunConsoleBlock(run) : ''}
                        </div>
                      </details>`;
                    })()
                : '';
              const prodHtml = deployRows.prodRow
                ? deployRows.prodRow.mode === 'workflow'
                  ? `<details class="pg-pub-stage ${prodIsCurrent ? 'is-current' : ''}" ${prodOpen ? 'open' : ''}>
                      <summary class="pg-pub-stage-header-row" style="cursor:pointer;list-style:none;">
                        <span class="pg-pub-stage-title" style="flex:1;min-width:0;">${ICONS.globe}<span>Promote to Prod</span></span>
                        <span class="pg-badge ${ciStatusLoading ? 'warning' : prodUpToDate ? 'success' : prodRunning ? 'warning' : stepBadgeClass(rsProd?.status || prodBtnState?.state, rsProd?.badge || prodBtnState?.badge || '')}">${escapeHtml(ciStatusLoading ? 'Checking…' : prodUpToDate ? 'Up to Date' : prodRunning ? 'Running' : rsProd?.badge || prodBtnState?.badge || 'Locked')}</span>
                      </summary>
                      <div style="display:flex;flex-direction:column;gap:4px;padding:6px 4px 2px;border-top:1px solid var(--pg-border);margin-top:4px;">
                        ${rsProd?.reason || prodBtnState?.reason ? `<div class="pg-subtitle" style="font-size:10px;${prodFailed ? 'color:var(--pg-danger);' : ''}">${escapeHtml(rsProd?.reason || prodBtnState?.reason || '')}</div>` : ''}
                        ${renderRunMetaStrip(prodFooterRun, deployRows.prodRow.workflowFile, 'prod', '', logForProd)}
                        ${logForProd && run ? renderRunConsoleBlock(run) : ''}
                      </div>
                    </details>`
                  : (() => {
                      const useRsProd = Boolean(rsProd);
                      const isProdAllowed = useRsProd ? Boolean(rsProd!.enabled) : Boolean(deployRows.prodRow.allowed);
                      const prodBadge = prodRunning
                        ? `<span class="pg-badge warning">Running</span>`
                        : prodUpToDate
                          ? `<span class="pg-badge success">Up to Date</span>`
                          : !isProdAllowed
                            ? `<span class="pg-badge warning">${escapeHtml(rsProd?.badge || 'Locked')}</span>`
                            : `<span class="pg-badge warning">${escapeHtml(rsProd?.badge || 'Update available')}</span>`;
                      const prodReason = prodRunning
                        ? rsProd?.reason || 'Production deploy in progress…'
                        : useRsProd
                          ? rsProd!.reason
                          : !deployRows.prodRow.allowed
                            ? deployRows.prodRow.reason
                            : 'Run Promote to Production from GitHub Actions.';
                      const prodWifUpgrade = detectProdWifUpgradeOpportunity(snapshot?.stack);
                      const prodWifCardHtml = prodWifUpgrade.needsUpgrade
                        ? `<div class="pg-confirm-box" style="margin-top:2px;gap:5px;">
                             <span style="font-size:10.5px;"><strong>Keyless GitHub Actions WIF available:</strong> ${escapeHtml(prodWifUpgrade.reason)}</span>
                             <button class="pg-btn primary" type="button" data-upgrade-prod-wif="${escapeHtml(prodWifUpgrade.suggestedProdCmd)}" style="align-self:flex-start;height:24px;font-size:10.5px;">Switch Production to GitHub Actions WIF</button>
                           </div>`
                        : '';
                      return `<details class="pg-pub-stage ${prodIsCurrent ? 'is-current' : ''}" ${prodOpen || prodWifUpgrade.needsUpgrade ? 'open' : ''}>
                        <summary class="pg-pub-stage-header-row" style="cursor:pointer;list-style:none;">
                          <span class="pg-pub-stage-title" style="flex:1;min-width:0;">${ICONS.globe}<span>Promote to Prod</span></span>
                          ${prodBadge}
                        </summary>
                        <div style="display:flex;flex-direction:column;gap:4px;padding:6px 4px 2px;border-top:1px solid var(--pg-border);margin-top:4px;">
                          ${prodReason ? `<div class="pg-subtitle" style="font-size:10px;">${escapeHtml(prodReason)}</div>` : ''}
                          ${prodWifCardHtml}
                          ${renderRunMetaStrip(prodFooterRun, ciForWs?.prodRef || 'prod', 'prod', '', logForProd)}
                          ${logForProd && run ? renderRunConsoleBlock(run) : ''}
                        </div>
                      </details>`;
                    })()
                : '';
              const rsRollback = ciForWs?.releaseState?.steps?.rollback_prod;
              const rollbackBadge = ciStatusLoading
                ? `<span class="pg-badge warning">Checking…</span>`
                : rsRollback?.status === 'running'
                  ? `<span class="pg-badge warning">Running</span>`
                  : rsRollback?.status === 'failed'
                    ? `<span class="pg-badge danger">${escapeHtml(rsRollback.badge || 'Failed')}</span>`
                    : rsRollback?.enabled
                      ? `<span class="pg-badge">${escapeHtml(rsRollback.badge || 'Ready')}</span>`
                      : `<span class="pg-badge">${escapeHtml(rsRollback?.badge || 'Unavailable')}</span>`;
              const rollbackReason = rsRollback?.reason || 'No previous Production revision available to roll back to.';
              const rollbackWfFile = String(
                (snapshot?.stack?.workflows as { rollback?: { file?: string } } | undefined)?.rollback?.file || '',
              ).trim();
              const rollbackWfBase = rollbackWfFile ? rollbackWfFile.split('/').pop() || rollbackWfFile : '';
              const rollbackRepoMatch = String(g.remoteUrl || '').match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
              const rollbackWfUrl =
                rollbackRepoMatch && /\.ya?ml$/i.test(rollbackWfBase)
                  ? `https://github.com/${rollbackRepoMatch[1]}/${rollbackRepoMatch[2]}/actions/workflows/${encodeURIComponent(rollbackWfBase)}`
                  : '';
              const rollbackLinkUrl =
                rsRollback?.status === 'running' && rsRollback?.runUrl ? rsRollback.runUrl : rollbackWfUrl;
              const rollbackHtml = deployRows.rollbackRow
                ? `<details class="pg-pub-stage">
                    <summary class="pg-pub-stage-header-row" style="cursor:pointer;list-style:none;">
                      <span class="pg-pub-stage-title" style="flex:1;min-width:0;">${ICONS.reload}<span>Rollback Production</span></span>
                      ${rollbackBadge}
                    </summary>
                    <div style="display:flex;flex-direction:column;gap:4px;padding:6px 4px 2px;border-top:1px solid var(--pg-border);margin-top:4px;">
                      <div class="pg-subtitle" style="font-size:10px;">${escapeHtml(rollbackReason)}</div>
                      ${rollbackLinkUrl ? `<div style="padding:2px 0;"><button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(rollbackLinkUrl)}" style="font-size:10px;">${rsRollback?.status === 'running' ? 'Live run ↗' : 'Workflow ↗'}</button></div>` : ''}
                    </div>
                  </details>`
                : '';
              const confirmProjectLabel = formatDisplayProjectName(snapshot?.stack?.projectName || '');
              const confirmHtml = pendingProdAction
                ? `<div class="pg-confirm-box" role="alertdialog" aria-label="Confirm Production Action">
                    <span>Confirm <strong>${pendingProdAction === 'deploy_prod' ? 'Promote to Production' : 'Rollback Production'}</strong> for <strong>${escapeHtml(confirmProjectLabel)}</strong>?</span>
                    <div class="pg-actions-row">
                      <button id="btn-confirm-prod" class="pg-btn danger" type="button">Confirm</button>
                      <button id="btn-cancel-prod" class="pg-btn" type="button">Cancel</button>
                    </div>
                  </div>`
                : '';
              const prConfirmHtml =
                pendingPrAction === 'merge'
                  ? `<div class="pg-confirm-box" role="alertdialog" aria-label="Confirm Merge and Cleanup">
                      <span>Squash-merge this PR, delete the remote branch, switch to <code>${escapeHtml(snapshot?.stack.baseBranch || 'base')}</code>, and delete only fully merged local branches?</span>
                      <div class="pg-actions-row">
                        <button id="btn-confirm-merge-pr" class="pg-btn primary" type="button">Confirm Merge</button>
                        <button id="btn-cancel-pr-action" class="pg-btn" type="button">Cancel</button>
                      </div>
                    </div>`
                  : pendingPrAction === 'send_pr'
                    ? `<div class="pg-confirm-box" role="alertdialog" aria-label="Confirm Push and Open PR">
                        <span>Push <code>${escapeHtml(snapshot?.git.branch || 'branch')}</code> and open/update Draft PR on GitHub?</span>
                        ${
                          Object.keys(snapshot?.stack.github?.pushEnv || {}).length > 0
                            ? `<label style="display:flex;align-items:center;gap:6px;font-size:11px;margin-top:4px;cursor:pointer;" title="${escapeHtml(Object.entries(snapshot?.stack.github?.pushEnv || {}).map(([k, v]) => `${k}=${v}`).join(' '))}">
                                 <input id="chk-apply-push-env" type="checkbox" checked />
                                 <span>Opt in to this repo's local pre-push hook</span>
                               </label>`
                            : ''
                        }
                        ${
                          snapshot?.stack.github?.requireConventionalTitle
                            ? `<label class="pg-field-label" style="margin-top:4px;">PR Title (lowercase Conventional Commit)
                                 <input id="input-pr-title" class="pg-input mono" type="text" placeholder="feat: add preview flow" value="${escapeHtml(pendingPrTitleDraft)}" />
                               </label>`
                            : ''
                        }
                        <div class="pg-actions-row">
                          <button id="btn-confirm-send-pr" class="pg-btn primary" type="button">Confirm Push &amp; PR</button>
                          <button id="btn-cancel-pr-action" class="pg-btn" type="button">Cancel</button>
                        </div>
                      </div>`
                    : '';
              const rs = ciForWs?.releaseState;
              const canShowHostingCards = rs?.canAccessHosting === true;
              if (!canShowHostingCards) return '';
              const promoteConfirmHtml = pendingProdAction === 'deploy_prod' ? confirmHtml : '';
              const rollbackConfirmHtml = pendingProdAction === 'rollback_prod' ? confirmHtml : '';
              return `${stageHtml}${prodHtml}${promoteConfirmHtml}${rollbackHtml}${rollbackConfirmHtml}${prConfirmHtml}`;
            };
            if (adaptive.mode === 'none') {
              return `<div style="display:flex;flex-direction:column;gap:8px;">
                <div class="pg-subcard" style="gap:6px;">
                  <strong style="font-size:12.5px;">Connect a provider to publish</strong>
                  <div class="pg-subtitle" style="font-size:11px;">Both GitHub and Google Cloud are optional. Connect only what this workspace needs.</div>
                  <div class="pg-actions-row" style="gap:6px;flex-wrap:wrap;">
                    <button id="btn-pub-connect-github" class="pg-btn primary" type="button">${ICONS.github} Connect Provider (GitHub)</button>
                    <button id="btn-pub-connect-cloud" class="pg-btn" type="button">${ICONS.cloud} Connect Google Cloud</button>
                  </div>
                </div>
                ${renderDeployRowsHtml()}
              </div>`;
            }
              const stageRunningForPr = Boolean(
                ciForWs?.stageRun?.status && ciForWs.stageRun.status.toLowerCase() !== 'completed',
              );
              const prodRunningForPr = Boolean(
                ciForWs?.prodRun?.status && ciForWs.prodRun.status.toLowerCase() !== 'completed',
              );
              const ciPendingForPr = Number(ciForWs?.ci?.pending || 0) > 0;
              const anyBusy = isRunning || stageRunningForPr || prodRunningForPr || ciPendingForPr || Boolean(prActionBusy);
              const nothingToPr = g.dirtyCount === 0 && g.aheadCount === 0;
              const prBtnLabel = prActionBusy === 'merge'
                ? 'Merging…'
                : prActionBusy === 'send_pr' || isRunning || stageRunningForPr || prodRunningForPr
                  ? 'Busy…'
                  : ciPendingForPr
                    ? 'Waiting…'
                    : nothingToPr
                      ? 'Synced'
                      : 'Run';
              const prBtnTitle = prActionBusy === 'merge'
                ? 'Merging PR and cleaning merged branch…'
                : ciPendingForPr
                  ? `Waiting for ${ciForWs?.ci?.pending} pending CI check(s) to finish.`
                  : anyBusy
                    ? 'Wait for the current step or deploy to finish.'
                    : nothingToPr
                      ? 'Branch is synced — no local edits or unpushed commits to send.'
                      : 'Push changes and open/update Draft PR';
              const prIsCurrent = nextAction.id === 'send_pr' || nextAction.id === 'merge_pr' || nextAction.id === 'wait_ci';
              const isReviewerOrOwner = ciForWs?.releaseState?.canReview === true;
              const openPrList = Array.isArray(ciForWs?.openPrs) ? ciForWs!.openPrs! : [];
              const staleBranchesList = Array.isArray(ciForWs?.staleMergedBranches) ? ciForWs!.staleMergedBranches! : [];
              const openPrCardsHtml = openPrList.length > 0
                ? `<div style="display:flex;flex-direction:column;gap:4px;margin-top:2px;">
                    ${openPrList.map((pr) => {
                      const pillCls = pr.state === 'ready' ? 'success' : pr.state === 'failed' ? 'danger' : 'warning';
                      const canShowReviewMerge = pr.canMerge && isReviewerOrOwner;
                      return `<div style="display:flex;flex-direction:column;gap:3px;padding:5px 7px;border-radius:6px;background:var(--pg-bg-elevated);border:1px solid var(--pg-border);font-size:10.5px;">
                        <div style="display:flex;align-items:center;gap:6px;">
                          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(`PR #${pr.number} — ${pr.title} (${pr.headRefName} → ${pr.baseRefName})`)}"><strong>PR #${pr.number}</strong> — ${escapeHtml(pr.title)}</span>
                          <span class="pg-badge ${pillCls}" style="font-size:9.5px;flex-shrink:0;">${escapeHtml(pr.badge)}</span>
                        </div>
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                          <span class="pg-subtitle" style="font-size:10px;flex:1;min-width:0;">${escapeHtml(pr.canMerge && !isReviewerOrOwner ? 'Ready for reviewer approval on GitHub.' : pr.reason)}</span>
                          ${pr.state === 'failed' && allowMsg ? `<button class="pg-btn primary" type="button" data-fix-open-pr-number="${escapeHtml(String(pr.number))}" data-fix-open-pr-title="${escapeHtml(pr.title)}" data-fix-open-pr-url="${escapeHtml(pr.url)}" data-fix-open-pr-failed="${escapeHtml(String(pr.failed))}" style="height:22px;padding:0 8px;font-size:10px;">${ICONS.sparkles} Fix in Chat</button>` : ''}
                          <button class="pg-btn ${canShowReviewMerge ? 'primary' : ''}" type="button" data-open-url="${escapeHtml(pr.url)}" style="height:22px;padding:0 8px;font-size:10px;">${canShowReviewMerge ? 'Review &amp; Merge on GitHub ↗' : 'Open on GitHub ↗'}</button>
                        </div>
                      </div>`;
                    }).join('')}
                  </div>`
                : '';
              const staleCleanupHtml = staleBranchesList.length > 0 && isReviewerOrOwner
                ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 6px;border-radius:6px;background:var(--pg-bg-elevated);border:1px solid var(--pg-border);font-size:10.5px;">
                    <span class="pg-subtitle" style="font-size:10px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(staleBranchesList.join(', '))}">${staleBranchesList.length} merged branch(es) can be cleaned</span>
                    <button id="btn-clean-stale-branches" class="pg-btn" type="button" ${anyBusy ? 'disabled' : ''} style="height:22px;padding:0 8px;font-size:10px;flex-shrink:0;">Clean Up Merged Branches (${staleBranchesList.length})</button>
                  </div>`
                : '';
              const singleOpenPr = openPrList.length === 1 ? openPrList[0] : null;
              const effectiveCiBadge = singleOpenPr
                ? `<span class="pg-badge ${singleOpenPr.state === 'ready' ? 'success' : singleOpenPr.state === 'failed' ? 'danger' : 'warning'}">${escapeHtml(singleOpenPr.badge)}</span>`
                : ciBadge;
              const showSeparateCiSummary = Boolean(hasBranchPr && ciForWs && ciForWs.ci.total > 0 && openPrList.length === 0);
              const showSeparateFailingHtml = Boolean(
                failingHtml && (openPrList.length === 0 || openPrList.some((p) => p.state === 'failed')),
              );
              const prHasDetails = Boolean(
                prFeedbackBanner ||
                  prePushHtml ||
                  showSeparateFailingHtml ||
                  openPrList.length > 0 ||
                  staleBranchesList.length > 0 ||
                  (showPublishRunLog && run && !['deploy_stage', 'deploy_stage_fast', 'stage_e2e', 'deploy_prod', 'rollback_prod'].includes(run.step)),
              );
              const versionCompareHtml = (() => {
                if (!ciForWs || (!hasStage && !hasProd)) return '';
                const baseName = snapshot.stack.baseBranch || g.defaultBranch || 'main';
                const shortId = (sha: string) => {
                  const clean = String(sha || '').trim();
                  return clean ? clean.slice(0, 7) : '';
                };
                const mainSha = shortId(ciForWs.stageRemoteSha || ciForWs.remoteSha || ciForWs.headSha || '');
                const stageSha = shortId(ciForWs.stageDeployedSha || ciForWs.stageLastSuccessRun?.headSha || '');
                const prodSha = shortId(ciForWs.prodDeployedSha || ciForWs.prodLastSuccessRun?.headSha || '');
                const stageMatch = Boolean(mainSha && stageSha && mainSha === stageSha);
                const prodMatch = Boolean(stageSha && prodSha && stageSha === prodSha);
                const chipStyle = (state: 'ok' | 'drift' | 'missing') =>
                  `display:inline-flex;align-items:center;gap:3px;padding:2px 5px;border-radius:4px;font-size:9.5px;white-space:nowrap;border:1px solid ${
                    state === 'ok'
                      ? 'var(--pg-success)'
                      : state === 'drift'
                        ? 'var(--pg-warning)'
                        : 'var(--pg-border)'
                  };background:var(--pg-bg-surface);color:var(--pg-text-primary);`;
                const stageChipState = !stageSha ? 'missing' : stageMatch ? 'ok' : 'drift';
                const prodChipState = !prodSha ? 'missing' : prodMatch ? 'ok' : 'drift';
                let hintText = '';
                if (hasStage && !stageSha) {
                  hintText = 'Staging version not recorded yet — run 2 · Deploy to Staging on GitHub (or check Settings → Hosting).';
                } else if (hasStage && !stageMatch) {
                  hintText = `Staging (${stageSha}) is behind ${baseName} (${mainSha}) — run 2 · Deploy to Staging on GitHub once CI is green.`;
                } else if (hasProd && !prodSha) {
                  hintText = 'Production version not recorded yet — run 3 · Promote to Production on GitHub after Staging passes.';
                } else if (hasProd && !prodMatch) {
                  hintText = `Production (${prodSha}) is behind Staging (${stageSha}) — run 3 · Promote to Production on GitHub to promote ${stageSha}.`;
                } else {
                  hintText = `All environments match ${baseName} (${mainSha || stageSha || prodSha}).`;
                }
                const stageUrl = String(snapshot.stack.stageUrl || '').trim();
                const prodUrl = String(snapshot.stack.prodUrl || '').trim();
                const envChip = (label: string, sha: string, state: 'ok' | 'drift' | 'missing', url: string, suffix: string) => {
                  const inner = `<strong>${escapeHtml(label)}</strong> <code>${escapeHtml(sha || 'none')}</code>${suffix}${url ? '↗' : ''}`;
                  if (url) {
                    return `<button type="button" data-open-url="${escapeHtml(url)}" title="${escapeHtml(`Open ${label} (${url})`)}" style="${chipStyle(state)}cursor:pointer;font-family:inherit;">${inner}</button>`;
                  }
                  return `<span style="${chipStyle(state)}">${inner}</span>`;
                };
                const workingBranchBorder =
                  branchModel.chipState === 'error'
                    ? 'var(--pg-danger)'
                    : branchModel.chipState === 'drift'
                      ? 'var(--pg-warning)'
                      : 'var(--pg-success)';
                const workingBranchChip = branchModel.onFeatureBranch
                  ? `<span style="display:inline-flex;align-items:center;gap:3px;white-space:nowrap;flex-shrink:0;padding:2px 6px;border-radius:999px;border:1px solid ${workingBranchBorder};background:var(--pg-bg-surface);color:var(--pg-text-primary);" title="${escapeHtml(branchModel.subtitle || branchModel.chipLabel)}"><strong>${escapeHtml(branchModel.chipLabel)}</strong>${branchModel.chipMeta ? ` <code>${escapeHtml(branchModel.chipMeta)}</code>` : ''}</span><span style="flex-shrink:0;">→</span>`
                  : '';
                return `<div style="display:flex;align-items:center;justify-content:space-between;gap:3px;flex-wrap:nowrap;overflow-x:auto;padding:4px 6px;border-radius:7px;background:var(--pg-bg-elevated);border:1px solid var(--pg-border);font-size:9.5px;color:var(--pg-text-muted);" data-version-compare="1" title="${escapeHtml(hintText)}">
                  ${workingBranchChip}<span style="${chipStyle(mainSha ? 'ok' : 'missing')}"><strong>${escapeHtml(baseName)}</strong> <code>${escapeHtml(mainSha || '—')}</code></span>
                  ${hasStage ? `<span style="flex-shrink:0;">→</span>${envChip('stage', stageSha, stageChipState, stageUrl, stageMatch ? '✓' : stageSha ? '↑' : '')}` : ''}
                  ${hasProd ? `<span style="flex-shrink:0;">→</span>${envChip('prod', prodSha, prodChipState, prodUrl, prodMatch ? '✓' : prodSha ? '↑' : '')}` : ''}
                </div>`;
              })();
              return `<div style="display:flex;flex-direction:column;gap:6px;">
              ${versionCompareHtml}
              <div class="pg-subtitle" style="font-size:10px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(statusLine)}">${escapeHtml(statusLine)}</div>
              ${nextActionHtml}
              ${prePushHtml}
              <details class="pg-pub-stage ${prIsCurrent ? 'is-current' : ''}" ${prHasDetails ? 'open' : ''}>
                <summary class="pg-pub-stage-header-row" style="cursor:pointer;list-style:none;">
                  <span class="pg-pub-stage-title" style="flex:1;min-width:0;">${ICONS.github}<span>Local → GitHub (PR)</span></span>
                  ${effectiveCiBadge}
                  ${nothingToPr && prBtnLabel === 'Synced' ? '' : `<button id="btn-ci-send-pr" class="pg-pub-stage-run-btn" type="button" ${anyBusy || nothingToPr ? 'disabled' : ''} title="${escapeHtml(prBtnTitle)}">${ICONS.play}<span>${prBtnLabel}</span></button>`}
                </summary>
                <div style="display:flex;flex-direction:column;gap:4px;padding:6px 4px 2px;border-top:1px solid var(--pg-border);margin-top:4px;">
                  <div class="pg-subtitle" style="font-size:10.5px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    ${ciForWs?.prUrl && openPrList.length === 0 ? `<button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(ciForWs.prUrl)}">Open PR ↗</button>` : ''}
                    ${
                      showSeparateCiSummary && ciForWs
                        ? `<span>✓ ${ciForWs.ci.passed} passed · ⏳ ${ciForWs.ci.pending} pending · ✗ ${ciForWs.ci.failed} failed</span>`
                        : !hasBranchPr && openPrList.length === 0
                          ? g.dirtyCount > 0 || g.aheadCount > 0
                            ? `<span style="color:var(--pg-warning);">Unpushed changes — open PR</span>`
                            : `<span>No open PR · matches ${escapeHtml(g.defaultBranch || snapshot.stack.baseBranch || 'main')}</span>`
                          : ''
                    }
                    ${ciForWs?.prUrl && openPrList.length === 0 ? (isReviewerOrOwner ? `<button id="btn-ci-merge-cleanup" class="pg-btn ${ciPassed && !anyBusy ? 'primary' : ''}" type="button" ${!ciPassed || anyBusy ? 'disabled' : ''} style="height:22px;padding:0 8px;font-size:10.5px;" title="${anyBusy ? 'Wait for the current step or deploy to finish.' : ciPassed ? 'Merge PR and delete merged branch' : 'Waiting for CI checks to pass before merging.'}">Merge &amp; Clean Branch</button>` : `<span>Waiting for reviewer approval on GitHub</span>`) : ''}
                  </div>
                  ${openPrCardsHtml}
                  ${staleCleanupHtml}
                  ${showSeparateFailingHtml ? failingHtml : ''}
                  ${
                    prFeedbackBanner
                      ? `<div class="pg-subtitle" role="status" style="font-size:10.5px;padding:6px 8px;margin-top:2px;border-radius:6px;background:var(--pg-bg-elevated);border:1px solid ${prFeedbackBanner.kind === 'error' ? 'var(--pg-danger)' : prFeedbackBanner.kind === 'success' ? 'var(--pg-success)' : 'var(--pg-border)'};color:${prFeedbackBanner.kind === 'error' ? 'var(--pg-danger)' : prFeedbackBanner.kind === 'success' ? 'var(--pg-success)' : 'var(--pg-text-secondary)'};display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                          <span style="flex:1;min-width:0;">${escapeHtml(prFeedbackBanner.message)}${prFeedbackBanner.url ? ` <button class="pg-pub-link-btn" type="button" data-open-url="${escapeHtml(prFeedbackBanner.url)}">Open PR ↗</button>` : ''}</span>
                          <button id="btn-dismiss-pr-feedback" class="pg-pub-link-btn" type="button" style="font-size:10px;opacity:0.8;">Dismiss</button>
                        </div>`
                      : ''
                  }
                  ${showPublishRunLog && run && !['deploy_stage', 'deploy_stage_fast', 'stage_e2e', 'deploy_prod', 'rollback_prod'].includes(run.step) ? renderRunConsoleBlock(run) : ''}
                </div>
              </details>
              ${preflightHtml}
              ${renderDeployRowsHtml()}
            </div>`;
          })()
        : ''
    }

    ${
      !hasAnyCloud
        ? `
      <details class="pg-details" ${!g.isRepo ? 'open' : ''}>
        <summary>Cloud Hosting (Optional)</summary>
        <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
          ${renderCompactCloudIdentityPicker(snapshot.stack.cloud)}
          <div class="pg-pub-url-group">
            <div class="pg-pub-url-row" style="padding:7px 10px;">
              <div>
                <strong style="font-size:12px;">Firebase Hosting</strong>
                <div class="pg-subtitle">Preview &amp; CDN</div>
              </div>
              <button id="pub-setup-firebase" class="pg-btn primary" type="button">${ICONS.sparkles} Setup</button>
            </div>
            <div class="pg-pub-url-row" style="padding:7px 10px;">
              <div>
                <strong style="font-size:12px;">Cloud Run</strong>
                <div class="pg-subtitle">Apps &amp; APIs</div>
              </div>
              <button id="pub-setup-cloudrun" class="pg-btn primary" type="button">${ICONS.sparkles} Setup</button>
            </div>
          </div>
          <div style="display:flex;justify-content:flex-end;">
            <button id="pub-setup-custom" class="pg-pub-link-btn" type="button">Custom command →</button>
          </div>
        </div>
      </details>`
        : ''
    }

    ${adaptive.mode === 'none' && showPublishRunLog && run ? renderRunConsoleBlock(run) : ''}
  `;

  if (showPublishRunLog && run) {
    bindRunConsoleListeners(pop);
  } else {
    pop.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const cmd = (btn as HTMLElement).dataset.copyCmd || '';
        if (cmd) void copyTextToClipboard(cmd, 'Copied command.');
      });
    });
  }

  pop.querySelector('#btn-preflight-recheck')?.addEventListener('click', async () => {
    const target = workflowPreflightCache?.target || 'stage';
    const preRes = await callAppTool('app_check_workflow_preflight', { target });
    const pre = evaluatePreflightOutcome(
      preRes as {
        isError?: boolean;
        structuredContent?: { ok?: boolean; error?: string; missingVars?: string[]; missingSecrets?: string[]; settingsUrl?: string };
      },
    );
    if (pre.ok) {
      workflowPreflightCache = null;
      showToast('All required GitHub Actions variables & secrets are ready.');
    } else {
      workflowPreflightCache = {
        target,
        ok: false,
        missingVars: pre.missingVars,
        missingSecrets: pre.missingSecrets,
        settingsUrl: pre.settingsUrl,
      };
      showToast(pre.error || 'Still missing required GitHub Actions config.');
    }
    renderPublishPopover();
  });

  const refreshAllPublishState = async () => {
    if (!snapshot || ciStatusLoading) return;
    const targetWs = snapshot.workspace;
    ciStatusLoading = true;
    renderPublishPopover();
    try {
      const statusRes = await callAppTool('app_get_status', {});
      if (statusRes.structuredContent && snapshot?.workspace === targetWs) {
        applySnapshot(statusRes.structuredContent as unknown as PipeGravitySnapshot);
      }
      const ciRes = await callAppTool('app_get_ci_status', {});
      const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
      if (ciData && snapshot?.workspace === targetWs) {
        setCiStatusCache(targetWs, ciData);
        void fetchFailedRunSummaryIfNeeded(ciData.stageRun, snapshot.stack.workflows?.stage?.file || 'stage');
        void fetchFailedRunSummaryIfNeeded(ciData.prodRun, snapshot.stack.workflows?.prod?.file || 'prod');
      }
      await maybeAutoSyncMergedBranch();
    } catch {
      showToast('Could not refresh GitHub / hosting status — please retry.');
    } finally {
      ciStatusLoading = false;
      syncCiAutoPolling();
      renderPublishPopover();
    }
  };

  pop.querySelector('#pub-sync-gh-status')?.addEventListener('click', () => {
    void refreshAllPublishState();
  });

  pop.querySelector('#btn-pub-connect-github')?.addEventListener('click', () => {
    publishPopoverOpen = false;
    settingsScope = 'github';
    openDrawer('settings');
    renderPublishPopover();
    renderSettingsDrawer();
  });
  pop.querySelector('#btn-pub-connect-cloud')?.addEventListener('click', () => {
    publishPopoverOpen = false;
    settingsScope = 'hosting';
    openDrawer('settings');
    renderPublishPopover();
    renderSettingsDrawer();
  });
  pop.querySelector('#btn-enable-push-env-hint')?.addEventListener('click', async () => {
    const btn = pop.querySelector('#btn-enable-push-env-hint') as HTMLButtonElement | null;
    const key = btn?.dataset.pushEnvKey || '';
    const value = btn?.dataset.pushEnvVal || '';
    if (!key) return;
    const prev = { ...(snapshot?.stack.github?.pushEnv || {}) };
    prev[key] = value;
    const res = await callAppTool('app_save_settings', { github: { pushEnv: prev } });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    prePushHookError = '';
    prFeedbackBanner = {
      kind: 'info',
      message: `Saved ${key}=${value} for this workspace — retrying push & Draft PR…`,
    };
    renderPublishPopover();
    (pop.querySelector('#btn-ci-send-pr') as HTMLButtonElement | null)?.click();
  });

  pop.querySelector('#btn-open-push-env-settings')?.addEventListener('click', () => {
    publishPopoverOpen = false;
    settingsScope = 'github';
    openDrawer('settings');
    renderPublishPopover();
    renderSettingsDrawer();
  });

  pop.querySelectorAll('[data-inspect-ci-check]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const checkName = (btn as HTMLElement).dataset.inspectCiCheck || '';
      const checkLink = (btn as HTMLElement).dataset.inspectCiLink || '';
      const prompt = buildWorkflowFixInChatPrompt({
        workflowName: checkName,
        runUrl: checkLink,
        stepName: checkName,
        errorLines: [`Check "${checkName}" failed.`],
        fastCheck: snapshot?.stack.gates.fastCheck || '',
      });
      void sendPromptToAgent(prompt, `Sent ${checkName} to chat.`);
    });
  });

  pop.querySelectorAll('[data-fix-db-grant]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = btn as HTMLElement;
      const runId = el.dataset.fixDbGrant || '';
      const kind = el.dataset.dbGrantKind || 'table';
      const target = el.dataset.dbGrantTarget || '';
      const runUrl = el.dataset.dbGrantUrl || '';
      const wfName = el.dataset.dbGrantWf || 'deploy workflow';
      const prompt = [
        `Fix the database permission error (PostgreSQL \`42501\`) in ${wfName}${runUrl ? ` (${runUrl})` : ''}.`,
        '',
        `Exact error: \`permission denied for ${kind} ${target}\``,
        '',
        'Instructions:',
        '1. Read and follow `AGENTS.md` and matching `.agents/skills/*/SKILL.md` first.',
        `2. Determine the least-privilege PostgreSQL \`GRANT\` required for the deploy IAM user on ${kind} \`${target}\` (and any related migration objects).`,
        '3. Do NOT read, print, or ask for secret values, and **STOP for explicit owner approval** before granting broad/owner roles (`roles/owner`, `roles/editor`, `cloudsqlsuperuser`) or changing RLS policies.',
        `4. Show the exact minimal \`GRANT\` SQL for approval, apply it once approved, and re-trigger the failed run (\`gh run rerun ${runId || '<run-id>'} --failed\`).`,
      ].join('\n');
      void sendPromptToAgent(prompt, `Sent ${target} DB grant fix to chat.`);
    });
  });

  pop.querySelectorAll('[data-open-cloud-settings]').forEach((btn) => {
    btn.addEventListener('click', () => {
      publishPopoverOpen = false;
      settingsScope = 'hosting';
      openDrawer('settings');
      renderPublishPopover();
      renderSettingsDrawer();
    });
  });

  pop.querySelectorAll<HTMLInputElement>('[data-env-fix-input]').forEach((inp) => {
    inp.addEventListener('input', () => {
      envFixValueDraft = inp.value;
    });
  });

  pop.querySelectorAll<HTMLButtonElement>('[data-apply-env-fix]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const varName = btn.dataset.applyEnvFix || '';
      const service = btn.dataset.envFixService || '';
      const projectId = btn.dataset.envFixProject || '';
      const region = btn.dataset.envFixRegion || '';
      const val = envFixValueDraft.trim();
      if (!varName || !val) {
        showToast(`Enter a value for ${varName || 'the env var'} first.`);
        return;
      }
      envFixBusy = true;
      renderPublishPopover();
      try {
        const res = await callAppTool('app_set_cloudrun_env_var', {
          service,
          projectId,
          region,
          name: varName,
          value: val,
        });
        const data = res.structuredContent as { ok?: boolean; reauthRequired?: boolean; error?: string } | undefined;
        if (res.isError || !data?.ok) {
          showToast(
            data?.reauthRequired
              ? 'Google Cloud session expired — click Reconnect Google Cloud.'
              : data?.error || `Could not set ${varName}.`,
          );
          return;
        }
        envFixValueDraft = '';
        showToast(`Set ${varName} on ${service}. Re-run the workflow from GitHub Actions when ready.`);
      } finally {
        envFixBusy = false;
        renderPublishPopover();
      }
    });
  });

  pop.querySelectorAll('[data-upgrade-prod-wif]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cmd = (btn as HTMLElement).dataset.upgradeProdWif || '';
      if (!cmd || !snapshot) return;
      (btn as HTMLButtonElement).disabled = true;
      (btn as HTMLButtonElement).textContent = 'Switching…';
      const saveRes = await callAppTool('app_save_settings', {
        gates: { deployProd: cmd },
      });
      if (saveRes.structuredContent) {
        applySnapshot(saveRes.structuredContent as unknown as PipeGravitySnapshot);
      }
      const ciRes = await callAppTool('app_get_ci_status', {});
      const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
      if (ciData && snapshot) {
        setCiStatusCache(snapshot.workspace, ciData);
      }
      showToast('Switched Production deploy to keyless GitHub Actions WIF.');
      renderPublishPopover();
    });
  });

  pop.querySelectorAll('[data-fix-workflow-run]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const el = btn as HTMLElement;
      const runId = el.dataset.fixWorkflowRun || '';
      const workflowName = el.dataset.fixWorkflowName || 'workflow';
      const runUrl = el.dataset.fixWorkflowUrl || '';
      if (!runId) return;
      showToast('Fetching failing step & log lines…');
      const res = await callAppTool('app_get_workflow_run_failure', { runId, workflowName, runUrl });
      const data = res.structuredContent as { ok?: boolean; prompt?: string } | undefined;
      const prompt =
        data?.prompt ||
        buildWorkflowFixInChatPrompt({
          workflowName,
          runId,
          runUrl,
          fastCheck: snapshot?.stack.gates.fastCheck || '',
        });
      void sendPromptToAgent(prompt, `Sent ${workflowName} failure to chat.`);
    });
  });

  pop.querySelector('#btn-ci-merge-cleanup')?.addEventListener('click', () => {
    if (!snapshot) return;
    pendingPrAction = 'merge';
    pendingPrWorkspace = snapshot.workspace;
    renderPublishPopover();
  });

  pop.querySelector('#btn-cancel-pr-action')?.addEventListener('click', () => {
    pendingPrAction = null;
    pendingPrWorkspace = '';
    pendingPrTitleDraft = '';
    renderPublishPopover();
  });

  pop.querySelectorAll('[data-fix-open-pr-number]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = btn as HTMLElement;
      const num = el.dataset.fixOpenPrNumber || '';
      const title = el.dataset.fixOpenPrTitle || `PR #${num}`;
      const url = el.dataset.fixOpenPrUrl || '';
      const failedCount = el.dataset.fixOpenPrFailed || '1';
      const fastCheck = snapshot?.stack.gates.fastCheck || '';
      const prompt = [
        `Fix the ${failedCount} failing GitHub Actions check(s) on PR #${num} (\`${title}\`${url ? ` — ${url}` : ''}):`,
        '',
        `1. Inspect exact check statuses with \`gh pr checks ${num}\` and fetch only failed logs via \`gh run view <run-id> --log-failed\`.`,
        '2. Root-cause every failure and handle edge cases cleanly (do NOT disable checks, weaken lint/TS rules, or re-run green jobs).',
        fastCheck ? `3. Verify locally with \`${fastCheck}\`.` : '3. Run the repo fast check locally to verify.',
        '4. Show the exact diff before pushing, and do NOT merge, mark ready, or read/expose secret values.',
        '5. After approval and push, re-run only failed jobs (`gh run rerun <run-id> --failed`).',
      ].join('\n');
      void sendPromptToAgent(prompt, `Sent PR #${num} failures to chat.`);
    });
  });

  pop.querySelectorAll('[data-update-open-pr]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!snapshot) return;
      const el = btn as HTMLButtonElement;
      const prNumber = el.dataset.updateOpenPr || '';
      if (!prNumber) return;
      prActionBusy = 'send_pr';
      renderPublishPopover();
      try {
        const res = await callAppTool('app_update_pr_branch', { prNumber });
        const data = res.structuredContent as { ok?: boolean; error?: string } | undefined;
        prFeedbackBanner = data?.ok
          ? { kind: 'success', message: `Updated PR #${prNumber} with latest base branch — waiting for CI.` }
          : { kind: 'error', message: data?.error || `Could not update PR #${prNumber}.` };
        const ciRes = await callAppTool('app_get_ci_status', {});
        const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
        if (ciData && snapshot) {
          setCiStatusCache(snapshot.workspace, ciData);
        }
      } finally {
        prActionBusy = null;
        renderPublishPopover();
      }
    });
  });

  pop.querySelectorAll('[data-merge-open-pr]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!snapshot) return;
      const el = btn as HTMLElement;
      pendingMergePrNumber = el.dataset.mergeOpenPr || '';
      pendingMergePrSha = el.dataset.mergeOpenPrSha || '';
      pendingPrAction = 'merge';
      pendingPrWorkspace = snapshot.workspace;
      renderPublishPopover();
    });
  });

  pop.querySelector('#btn-clean-stale-branches')?.addEventListener('click', async () => {
    if (!snapshot) return;
    prActionBusy = 'merge';
    renderPublishPopover();
    try {
      const res = await callAppTool('app_merge_and_cleanup_pr', { skipMerge: true });
      const data = res.structuredContent as (PipeGravitySnapshot & { mergeResult?: { ok: boolean; deletedBranches?: string[]; unmergedBranches?: string[]; error?: string } }) | undefined;
      if (data) applySnapshot(data);
      const mr = data?.mergeResult;
      if (mr?.ok) {
        const deleted = mr.deletedBranches?.length ? mr.deletedBranches.join(', ') : 'none';
        prFeedbackBanner = { kind: 'success', message: `Cleaned merged branch(es): ${deleted}.` };
      } else {
        prFeedbackBanner = { kind: 'error', message: mr?.error || 'Could not clean merged branches.' };
      }
      const ciRes = await callAppTool('app_get_ci_status', {});
      const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
      if (ciData && snapshot) {
        setCiStatusCache(snapshot.workspace, ciData);
      }
    } finally {
      prActionBusy = null;
      renderPublishPopover();
    }
  });

  pop.querySelector('#btn-confirm-merge-pr')?.addEventListener('click', async () => {
    if (!snapshot || pendingPrWorkspace !== snapshot.workspace) {
      pendingPrAction = null;
      pendingMergePrNumber = '';
      pendingMergePrSha = '';
      pendingPrWorkspace = '';
      renderPublishPopover();
      return;
    }
    const targetPrNum = pendingMergePrNumber;
    const targetPrSha = pendingMergePrSha || ciStatusCache?.prHeadSha || '';
    pendingPrAction = null;
    pendingMergePrNumber = '';
    pendingMergePrSha = '';
    pendingPrWorkspace = '';
    prActionBusy = 'merge';
    renderPublishPopover();
    try {
      const res = await callAppTool('app_merge_and_cleanup_pr', {
        ...(targetPrNum ? { prNumber: targetPrNum } : {}),
        expectedHeadSha: targetPrSha,
        readyIfDraft: true,
      });
      const data = res.structuredContent as (PipeGravitySnapshot & { mergeResult?: { ok: boolean; deletedBranches?: string[]; unmergedBranches?: string[]; error?: string } }) | undefined;
      if (data) applySnapshot(data);
      const mr = data?.mergeResult;
      if (mr?.ok) {
        const unmergedNote = mr.unmergedBranches?.length
          ? ` Kept unmerged: ${mr.unmergedBranches.join(', ')}.`
          : '';
        prFeedbackBanner = {
          kind: 'success',
          message: `Merged & cleaned: ${mr.deletedBranches?.join(', ') || 'branch deleted'}.${unmergedNote}`,
        };
        const ciRes = await callAppTool('app_get_ci_status', {});
        const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
        if (ciData && snapshot) {
          setCiStatusCache(snapshot.workspace, ciData);
        }
      } else {
        prFeedbackBanner = {
          kind: 'error',
          message: mr?.error || 'Merge/cleanup failed.',
        };
      }
    } finally {
      prActionBusy = null;
      renderPublishPopover();
    }
  });

  pop.querySelector('#btn-ci-send-pr')?.addEventListener('click', async () => {
    if (!snapshot) return;
    prePushHookError = '';
    // 1. Run optional gates.fastCheck first and WAIT for final result via shared pure helper
    if (snapshot.stack.gates.fastCheck && snapshot.steps.fast_check?.status !== 'passed') {
      showToast('Running fast check before opening PR…');
      await triggerStep('fast_check', false);
      const finalStatus = await waitForStepStatus({
        step: 'fast_check',
        timeoutMs: 120000,
        poll: async () => {
          const stRes = await callAppTool('app_get_status', { passive: true });
          const stSnap = stRes.structuredContent as unknown as PipeGravitySnapshot | undefined;
          if (stSnap) applySnapshot(stSnap, { fromPoll: true });
          return stSnap || null;
        },
      });
      if (finalStatus !== 'passed') {
        showToast(
          finalStatus === 'timeout'
            ? 'Fast check timed out — push blocked.'
            : 'Fast check failed — fix issues before pushing to GitHub.',
        );
        return;
      }
    }
    // 2. Auto-generate a strict lowercase Conventional Commit title from commit/branch and open Draft PR directly
    pendingPrAction = null;
    pendingPrWorkspace = '';
    const autoTitle = suggestConventionalPrTitle({
      branch: snapshot.git.branch,
      baseBranch: snapshot.stack.baseBranch || snapshot.git.defaultBranch || 'main',
      headCommit: snapshot.git.headCommit,
    });
    pendingPrTitleDraft = '';
    renderPublishPopover();
    showToast(`Opening Draft PR: ${autoTitle}`);
    const res = await callAppTool('app_create_pr', {
      draft: true,
      applyPushEnv: Object.keys(snapshot.stack.github?.pushEnv || {}).length > 0,
      targetRepo: g.isFork ? 'upstream' : 'origin',
      prTitle: autoTitle,
      ...(prAssigneeDraft ? { assignee: prAssigneeDraft } : {}),
      ...(prMilestoneDraft ? { milestone: prMilestoneDraft } : {}),
    });
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
    const prRes = nextSnap?.draftPrResult as (PipeGravitySnapshot['draftPrResult'] & { prePushHookBlocked?: boolean }) | undefined;
    if (nextSnap) applySnapshot(nextSnap);
    if (prRes?.ok && prRes.prUrl) {
      setPrFeedbackFromResult(prRes, snapshot?.stack.baseBranch || 'main');
      renderPublishPopover();
      showToast(prRes.existing ? `Updated PR: ${prRes.prUrl}` : `Draft PR opened: ${prRes.prUrl}`);
      const ciRes = await callAppTool('app_get_ci_status', {});
      const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
      if (ciData && snapshot) {
        setCiStatusCache(snapshot.workspace, ciData);
        renderPublishPopover();
      }
    } else if (prRes?.prePushHookBlocked) {
      prePushHookError = prRes.error || 'Push blocked by local pre-push hook.';
      prFeedbackBanner = null;
      renderPublishPopover();
    } else {
      setPrFeedbackFromResult(prRes, snapshot?.stack.baseBranch || 'main');
      renderPublishPopover();
    }
  });

  pop.querySelector('#btn-dismiss-pr-feedback')?.addEventListener('click', () => {
    prFeedbackBanner = null;
    renderPublishPopover();
  });

  pop.querySelector('#input-pr-title')?.addEventListener('input', (ev) => {
    pendingPrTitleDraft = (ev.currentTarget as HTMLInputElement).value;
  });

  pop.querySelector('#btn-confirm-send-pr')?.addEventListener('click', async () => {
    if (!snapshot || pendingPrWorkspace !== snapshot.workspace) {
      pendingPrAction = null;
      pendingPrWorkspace = '';
      renderPublishPopover();
      return;
    }
    let prTitle: string | undefined;
    if (snapshot.stack.github?.requireConventionalTitle) {
      const inp = pop.querySelector('#input-pr-title') as HTMLInputElement | null;
      const trimmed = (inp?.value || pendingPrTitleDraft || '').trim();
      const convRe = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._-]+\))?!?: [a-z0-9].*/;
      if (!convRe.test(trimmed)) {
        showToast('Title must match strict lowercase Conventional Commits (e.g. feat: add flow).');
        return;
      }
      prTitle = trimmed;
    }
    pendingPrAction = null;
    pendingPrTitleDraft = '';
    renderPublishPopover();
    showToast('Opening Draft PR on GitHub…');
    const res = await callAppTool('app_create_pr', {
      draft: true,
      applyPushEnv: (pop.querySelector('#chk-apply-push-env') as HTMLInputElement | null)?.checked !== false,
      targetRepo: g.isFork ? 'upstream' : 'origin',
      ...(prTitle ? { prTitle } : {}),
      ...(prAssigneeDraft ? { assignee: prAssigneeDraft } : {}),
      ...(prMilestoneDraft ? { milestone: prMilestoneDraft } : {}),
    });
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
    const prRes = nextSnap?.draftPrResult as (PipeGravitySnapshot['draftPrResult'] & { prePushHookBlocked?: boolean }) | undefined;
    if (nextSnap) applySnapshot(nextSnap);
    if (prRes?.ok && prRes.prUrl) {
      showToast(prRes.existing ? `Updated PR: ${prRes.prUrl}` : `Draft PR opened: ${prRes.prUrl}`);
      const ciRes = await callAppTool('app_get_ci_status', {});
      const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
      if (ciData && snapshot) {
        setCiStatusCache(snapshot.workspace, ciData);
        renderPublishPopover();
      }
    } else if (prRes?.prePushHookBlocked) {
      prePushHookError = prRes.error || 'Push blocked by local pre-push hook.';
      prFeedbackBanner = null;
      renderPublishPopover();
    } else {
      setPrFeedbackFromResult(prRes, snapshot?.stack.baseBranch || 'main');
      renderPublishPopover();
    }
  });

  pop.querySelector('#pub-start-preview')?.addEventListener('click', () => {
    void startOrTogglePreview('start');
  });

  pop.querySelector('#pub-view-errors')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    errorDrawerOpen = true;
    renderErrorsUI();
  });
  pop.querySelector('#pub-clear-recheck')?.addEventListener('click', () => {
    capturedErrors = [];
    renderErrorsUI();
    selectedElement = null;
    $('selection-bar').classList.remove('visible');
    postToPreviewBridge({ cmd: 'navigate', action: 'reload' });
    showToast('Cleared preview errors & reloaded preview.');
  });
  pop.querySelector('#pub-fix-errors-chat')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    const summary = capturedErrors
      .slice(0, 5)
      .map((e, i) => `${i + 1}. [${e.kind}] ${e.message}${e.url ? ` (${e.url})` : ''}`)
      .join('\n');
    void sendPromptToAgent(
      `Please fix these Live Preview runtime error(s) in \`${snapshot?.workspace || ''}\` so we can safely publish:\n\n${summary}`,
      'Sent preview errors to chat to fix.',
    );
  });

  pop.querySelector('#pub-open-cloud-settings')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    openDrawer('settings', hasAnyCloud ? 'hosting' : 'github');
  });
  pop.querySelector('#pub-set-url-link')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    openDrawer('settings', 'hosting');
  });
  pop.querySelector('#pub-setup-custom')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    selectedHostingProvider = 'custom';
    openDrawer('settings', 'hosting');
  });

  if (!hasAnyCloud) {
    pop.querySelector('#pub-cloud-open-settings')?.addEventListener('click', () => {
      setPublishPopoverOpen(false);
      openDrawer('settings', 'hosting');
    });
  }

  pop.querySelector('#pub-setup-firebase')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    void sendPromptToAgent(
      buildCloudSetupPrompt('firebase'),
      'Asked agent to set up Firebase Hosting.',
    );
  });
  pop.querySelector('#pub-setup-cloudrun')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    void sendPromptToAgent(
      buildCloudSetupPrompt('cloudrun'),
      'Asked agent to set up Google Cloud Run.',
    );
  });

  pop.querySelectorAll('[data-copy-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = (btn as HTMLElement).dataset.copyUrl || '';
      if (u) void copyTextToClipboard(u, 'Copied website URL.');
    });
  });

  pop.querySelectorAll('[data-open-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = (btn as HTMLElement).dataset.openUrl || '';
      if (u) void openUrlOrPane(u);
    });
  });

  pop.querySelectorAll('[data-run-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const step = (btn as HTMLElement).dataset.runStep || '';
      void triggerStep(step, false);
    });
  });

  pop.querySelector('#btn-req-prod')?.addEventListener('click', () => {
    if (!snapshot) return;
    pendingProdAction = 'deploy_prod';
    pendingProdWorkspace = snapshot.workspace;
    renderPublishPopover();
  });
  pop.querySelector('#btn-req-rollback')?.addEventListener('click', () => {
    if (!snapshot) return;
    pendingProdAction = 'rollback_prod';
    pendingProdWorkspace = snapshot.workspace;
    renderPublishPopover();
  });
  pop.querySelector('#btn-cancel-prod')?.addEventListener('click', () => {
    pendingProdAction = null;
    pendingProdWorkspace = '';
    renderPublishPopover();
  });
  pop.querySelector('#btn-confirm-prod')?.addEventListener('click', () => {
    const act = pendingProdAction;
    const boundWs = pendingProdWorkspace;
    pendingProdAction = null;
    pendingProdWorkspace = '';
    if (!act || !snapshot || boundWs !== snapshot.workspace) {
      renderPublishPopover();
      return;
    }
    void triggerStep(act, true);
  });
}

function renderErrorsUI() {
  const count = capturedErrors.length;
  $('err-count').textContent = String(count);

  const btnErrors = $('btn-errors');
  btnErrors.style.display = count > 0 ? 'inline-flex' : 'none';
  if (count === 0) errorDrawerOpen = false;

  $('error-drawer').classList.toggle('open', errorDrawerOpen);
  updatePublishButtonState();
  if (publishPopoverOpen) renderPublishPopover();

  const list = $('error-list');
  if (count === 0) {
    list.innerHTML = '';
    return;
  }

  const allowMsg = canSendMessage();
  list.innerHTML = capturedErrors
    .map(
      (err, idx) => `
      <div class="pg-error-card">
        <div class="pg-card-head">
          <div class="pg-actions-row">
            <span class="pg-badge danger">${escapeHtml(err.kind)}</span>
            <span class="pg-badge">${escapeHtml(err.route)}</span>
          </div>
          ${
            allowMsg
              ? `<div class="pg-actions-row">
                  <button class="pg-pill-btn" data-fix-error="${idx}" data-bg="0" type="button">${ICONS.sparkles} Fix in Chat</button>
                  <button class="pg-pill-btn primary" data-fix-error="${idx}" data-bg="1" type="button" title="Run autonomous fix in a quiet background conversation">${ICONS.zap} Quiet Fix</button>
                </div>`
              : ''
          }
        </div>
        <div style="font-weight:600;word-break:break-word;">${escapeHtml(err.message)}</div>
        ${err.stack ? `<pre class="pg-error-stack">${escapeHtml(err.stack)}</pre>` : ''}
      </div>
    `,
    )
    .join('');

  list.querySelectorAll('[data-fix-error]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number((btn as HTMLElement).dataset.fixError);
      const isBg = (btn as HTMLElement).dataset.bg === '1';
      const err = capturedErrors[idx];
      if (!err) return;
      const prompt = [
        `Please diagnose and fix this runtime issue captured in PipeGravity Live Preview:`,
        `- **Workspace**: \`${snapshot?.workspace || ''}\``,
        `- **Route**: \`${err.route}\``,
        `- **Type**: \`${err.kind}\``,
        `- **Message**: ${err.message}`,
        err.stack ? `\n\`\`\`text\n${err.stack}\n\`\`\`` : '',
      ]
        .filter(Boolean)
        .join('\n');
      await sendPromptToAgent(
        prompt,
        isBg ? 'Dispatched quiet background fix.' : 'Sent issue to Antigravity chat.',
        { background: isBg },
      );
    });
  });
}

function renderGitInitOrIdentityBlock(prefixId: string): string {
  if (!snapshot) return '';
  const g = snapshot.git;
  if (g.isRepo && g.hasGitIdentity) return '';

  const nameVal = gitNameDraft || g.gitUserName || '';
  const emailVal = gitEmailDraft || g.gitUserEmail || '';
  const allowMsg = canSendMessage();

  return `
    <div class="pg-subcard">
      <div style="font-weight:600;font-size:12.5px;">
        ${!g.isRepo ? 'Enable Version History & Checkpoints' : 'Set Git Author Name & Email'}
      </div>
      <div class="pg-subtitle">
        ${
          !g.isRepo
            ? 'Adds instant undo checkpoints, safe branches, and a secret-blocking .gitignore.'
            : 'Needed once so Git knows who saved your commits.'
        }
      </div>
      ${
        !g.hasGitIdentity
          ? `<div class="pg-field-grid">
              <input id="${prefixId}-git-name" class="pg-input" type="text" placeholder="Your Name (e.g. Alex Rivera)" value="${escapeHtml(nameVal)}" />
              <input id="${prefixId}-git-email" class="pg-input mono" type="email" placeholder="Email (e.g. alex@users.noreply.github.com)" value="${escapeHtml(emailVal)}" />
            </div>`
          : ''
      }
      <div class="pg-actions-row">
        <button id="${prefixId}-btn-init-git" class="pg-btn primary" type="button">
          ${!g.isRepo ? 'Start Version History' : 'Save Author Info'}
        </button>
        ${
          allowMsg
            ? `<button id="${prefixId}-btn-ask-git" class="pg-btn" type="button">${ICONS.sparkles} Ask Agent</button>`
            : ''
        }
      </div>
    </div>
  `;
}

function bindGitInitBlock(prefixId: string) {
  const nameInp = document.getElementById(`${prefixId}-git-name`) as HTMLInputElement | null;
  const emailInp = document.getElementById(`${prefixId}-git-email`) as HTMLInputElement | null;
  nameInp?.addEventListener('input', () => {
    gitNameDraft = nameInp.value;
  });
  emailInp?.addEventListener('input', () => {
    gitEmailDraft = emailInp.value;
  });

  document.getElementById(`${prefixId}-btn-init-git`)?.addEventListener('click', async () => {
    const res = await callAppTool('app_init_git', {
      userName: nameInp ? nameInp.value.trim() : gitNameDraft,
      userEmail: emailInp ? emailInp.value.trim() : gitEmailDraft,
      createGitignore: true,
      initialBranch: snapshot?.stack.baseBranch || 'main',
    });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    const initRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)
      ?.gitInitResult;
    showToast(initRes?.ok ? initRes.message || 'Git ready!' : initRes?.error || 'Setup failed.');
  });

  document.getElementById(`${prefixId}-btn-ask-git`)?.addEventListener('click', () => {
    const prompt = `Please initialize Git version history, verify a safe .gitignore, check my Git author name/email, and help connect GitHub for \`${snapshot?.workspace || 'this project'}\`.`;
    void sendPromptToAgent(prompt, 'Asked agent to set up Git & GitHub.');
  });
}

async function triggerStep(step: string, confirmProd: boolean, commitMessage?: string) {
  forceExpandConsole = true;
  dismissedRunConsoleId = '';
  const res = await callAppTool('app_run_step', {
    step,
    confirmProd,
    commitMessage,
  });
  if (res.structuredContent) {
    applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
  }
  ensurePollingMode();
}

function flushPendingCloudViewRefresh() {
  if (!pendingCloudViewRefresh) return;
  const setEl = document.getElementById('drawer-settings');
  if (activeDrawer === 'settings' && hasFocusedFormControl(setEl)) return;
  pendingCloudViewRefresh = false;
  if (activeDrawer === 'settings' && settingsScope === 'hosting') {
    const bodyEl = document.getElementById('drawer-settings-body');
    const prevScroll = bodyEl ? bodyEl.scrollTop : 0;
    const openDetails = captureOpenDetailsSummaries(setEl);
    renderSettingsDrawer();
    restoreOpenDetailsSummaries(setEl, openDetails);
    if (bodyEl) bodyEl.scrollTop = prevScroll;
  }
  if (publishPopoverOpen) {
    renderPublishPopover();
    if (snapshot?.git.isRepo && !ciStatusLoading) {
      const wsAtOpen = snapshot.workspace;
      void (async () => {
        try {
          const ciRes = await callAppTool('app_get_ci_status', {});
          const ciData = ciRes.structuredContent as Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'> | undefined;
          if (ciData && snapshot && snapshot.workspace === wsAtOpen) {
            setCiStatusCache(wsAtOpen, ciData);
            if (publishPopoverOpen) renderPublishPopover();
          }
        } catch {
          // non-fatal background recovery check
        }
      })();
    }
  }
}

function refreshActiveCloudViews(opts: { deferIfFocused?: boolean } = {}) {
  if (activeDrawer === 'settings' && settingsScope === 'hosting') {
    const setEl = document.getElementById('drawer-settings');
    if (opts.deferIfFocused && hasFocusedFormControl(setEl)) {
      pendingCloudViewRefresh = true;
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && !activeEl.dataset.pgBlurHooked) {
        activeEl.dataset.pgBlurHooked = '1';
        activeEl.addEventListener(
          'blur',
          () => {
            delete activeEl.dataset.pgBlurHooked;
            window.setTimeout(() => flushPendingCloudViewRefresh(), 0);
          },
          { once: true },
        );
      }
    } else {
      pendingCloudViewRefresh = false;
      const bodyEl = document.getElementById('drawer-settings-body');
      const prevScroll = bodyEl ? bodyEl.scrollTop : 0;
      const openDetails = captureOpenDetailsSummaries(setEl);
      renderSettingsDrawer();
      restoreOpenDetailsSummaries(setEl, openDetails);
      if (bodyEl) bodyEl.scrollTop = prevScroll;
    }
  }
  if (publishPopoverOpen) {
    const popEl = document.getElementById('publish-popover');
    if (!(opts.deferIfFocused && hasFocusedFormControl(popEl))) {
      renderPublishPopover();
    }
  }
}

async function loadCloudAccounts(force = false) {
  if (cloudAccountsLoading) return;
  if (cloudAccountsLoaded && !force) return;
  cloudAccountsLoading = true;
  try {
    const res = await callAppTool('app_cloud_auth', { action: 'list_accounts' });
    const data = (res.structuredContent as { cloudAuthResult?: CloudAuthResult } | undefined)
      ?.cloudAuthResult;
    cloudAccountsLoaded = true;
    if (data) {
      cloudGcloudInstalled = data.gcloudInstalled !== false;
      cloudAccounts = Array.isArray(data.accounts) ? data.accounts : [];
      if (!data.ok && data.error) {
        cloudAuthError = data.error;
        cloudReauthRequired = Boolean(data.reauthRequired);
      } else {
        leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
      }
      const d = ensureSettingsDraft();
      const selectedAcct = d?.gcpAccount || snapshot?.stack.cloud?.gcpAccount || '';
      if (selectedAcct && !cloudProjectsByAccount[selectedAcct]) {
        void loadCloudProjects(selectedAcct, false);
      }
    }
  } catch {
    cloudAccountsLoaded = true;
  } finally {
    cloudAccountsLoading = false;
    refreshActiveCloudViews({ deferIfFocused: !force });
  }
}

async function loadCloudProjects(
  account: string,
  force = false,
  opts: { skipInitialRender?: boolean } = {},
) {
  const clean = String(account || '').trim();
  if (!clean) return;
  if (cloudProjectsLoading && cloudProjectsLoadingAccount === clean && !force) return;
  if (cloudProjectsByAccount[clean] && !force) return;
  const reqToken = ++cloudProjectsReqToken;
  cloudProjectsAttempted.add(clean);
  cloudProjectsLoading = true;
  cloudProjectsLoadingAccount = clean;
  leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
  cloudReauthRequired = false;
  if (!opts.skipInitialRender) {
    refreshActiveCloudViews({ deferIfFocused: !force });
  }
  try {
    const res = await callAppTool('app_cloud_auth', { action: 'list_projects', account: clean });
    const data = (res.structuredContent as { cloudAuthResult?: CloudAuthResult } | undefined)
      ?.cloudAuthResult;
    if (data) {
      cloudGcloudInstalled = data.gcloudInstalled !== false;
      if (data.ok) {
        cloudProjectsByAccount[clean] = Array.isArray(data.projects) ? data.projects : [];
        if (reqToken === cloudProjectsReqToken) {
          cloudReauthRequired = false;
          leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
        }
      } else if (reqToken === cloudProjectsReqToken) {
        cloudReauthRequired = Boolean(data.reauthRequired);
        cloudAuthError = data.error || `Could not list GCP projects for ${clean}.`;
      }
    } else if (reqToken === cloudProjectsReqToken) {
      const firstBlock = res.content?.[0];
      const errText = firstBlock && 'text' in firstBlock ? firstBlock.text : '';
      cloudAuthError = errText || `Could not list GCP projects for ${clean}. Click ↻ to retry.`;
    }
  } catch {
    if (reqToken === cloudProjectsReqToken) {
      cloudAuthError = `Could not list GCP projects for ${clean}.`;
    }
  } finally {
    if (reqToken === cloudProjectsReqToken) {
      cloudProjectsLoading = false;
      cloudProjectsLoadingAccount = '';
      refreshActiveCloudViews({ deferIfFocused: !force });
    }
  }
}

function cloudResourceCacheKey(account: string, projectId: string): string {
  return `${account.trim()}::${projectId.trim()}`;
}

function normalizeCloudUrl(raw: string): string {
  const text = String(raw || '').trim();
  if (!text) return '';
  if (/^https?:\/\//i.test(text)) return text.replace(/\/+$/, '');
  return `https://${text.replace(/^\/+/, '').replace(/\/+$/, '')}`;
}

function purgeCloudResourcesForAccount(account: string) {
  const prefix = `${String(account || '').trim()}::`;
  if (prefix === '::') return;
  for (const k of Object.keys(cloudResourcesByKey)) {
    if (k.startsWith(prefix)) delete cloudResourcesByKey[k];
  }
  for (const k of Array.from(cloudResourcesAttempted)) {
    if (k.startsWith(prefix)) cloudResourcesAttempted.delete(k);
  }
}

async function loadCloudResources(
  account: string,
  projectId: string,
  region = '',
  forceRefresh = false,
  opts: { skipInitialRender?: boolean } = {},
) {
  const cleanAcct = String(account || '').trim();
  const cleanProj = String(projectId || '').trim();
  const cleanReg = String(region || '').trim();
  if (!cleanAcct || !cleanProj) return;
  const key = cloudResourceCacheKey(cleanAcct, cleanProj);
  if (cloudResourcesLoadingKey === key && !forceRefresh) return;
  if (cloudResourcesByKey[key] && !forceRefresh) return;

  const reqToken = ++cloudResourcesReqToken;
  cloudResourcesAttempted.add(key);
  cloudResourcesLoadingKey = key;
  cloudResourcesError = '';
  if (!opts.skipInitialRender) {
    refreshActiveCloudViews({ deferIfFocused: !forceRefresh });
  }
  try {
    const res = await callAppTool('app_list_gcloud_resources', {
      account: cleanAcct,
      projectId: cleanProj,
      region: cleanReg,
      forceRefresh,
    });
    const data = (res.structuredContent as { cloudResourcesResult?: CloudResourcesResult } | undefined)
      ?.cloudResourcesResult;
    if (data) {
      cloudGcloudInstalled = data.gcloudInstalled !== false;
      if (data.ok) {
        cloudResourcesByKey[key] = data;
        if (reqToken === cloudResourcesReqToken) {
          cloudReauthRequired = false;
          cloudResourcesError = '';
        }
      } else if (reqToken === cloudResourcesReqToken) {
        cloudReauthRequired = Boolean(data.reauthRequired);
        cloudResourcesError = data.error || `Could not list resources for ${cleanProj}.`;
      }
    } else if (reqToken === cloudResourcesReqToken) {
      const firstBlock = res.content?.[0];
      const rawText = firstBlock && 'text' in firstBlock ? String(firstBlock.text || '') : '';
      cloudResourcesError = /unknown tool|not found/i.test(rawText)
        ? 'Refresh the PipeGravity MCP server (or reload window) to activate live resource discovery, then click ↻.'
        : rawText || `Could not list cloud resources for ${cleanProj}. Click ↻ to retry.`;
    }
  } catch (err) {
    if (reqToken === cloudResourcesReqToken) {
      cloudResourcesError = formatMcpErrorForToast(
        err,
        `Could not list cloud resources for ${cleanProj}.`,
      );
    }
  } finally {
    if (reqToken === cloudResourcesReqToken && cloudResourcesLoadingKey === key) {
      cloudResourcesLoadingKey = '';
      refreshActiveCloudViews({ deferIfFocused: !forceRefresh });
    }
  }
}

async function bindDiscoveredCloudResource(
  target: 'stage' | 'prod',
  url: string,
  region = '',
  opts: { serviceName?: string; keepExistingUrl?: boolean; clearOpposite?: boolean } = {},
) {
  const cleanUrl = normalizeCloudUrl(url);
  const cleanReg = String(region || '').trim();
  const cleanSvc = String(opts.serviceName || '').trim();
  if ((!cleanUrl && !cleanSvc) || cloudResourceBindingInFlight) return;
  cloudResourceBindingInFlight = `${target}::${cleanUrl || cleanSvc}`;
  pendingCloudBind = null;
  confirmUnbindUrlTarget = '';
  refreshActiveCloudViews();
  try {
    const d = ensureSettingsDraft();
    const currentReg = (d?.gcpRegion || snapshot?.stack.cloud?.gcpRegion || '').trim();
    const payload: Record<string, unknown> = {};
    if (!opts.keepExistingUrl && cleanUrl) {
      if (target === 'stage') payload.stageUrl = cleanUrl;
      else payload.prodUrl = cleanUrl;
    }
    if (opts.clearOpposite) {
      if (target === 'stage') payload.prodUrl = '';
      else payload.stageUrl = '';
    }
    const cloudPatch: Record<string, string> = {};
    if (cleanReg && !currentReg) {
      cloudPatch.gcpRegion = cleanReg;
    }
    if (cleanSvc) {
      if (target === 'stage') cloudPatch.stageService = cleanSvc;
      else cloudPatch.prodService = cleanSvc;
    }
    if (opts.clearOpposite) {
      if (target === 'stage') cloudPatch.prodService = '';
      else cloudPatch.stageService = '';
    }
    if (Object.keys(cloudPatch).length > 0) {
      payload.cloud = {
        gcpAccount: (d?.gcpAccount || snapshot?.stack.cloud?.gcpAccount || '').trim(),
        gcpProjectId: (d?.gcpProjectId || snapshot?.stack.cloud?.gcpProjectId || '').trim(),
        gcpRegion: cloudPatch.gcpRegion ?? currentReg,
        ...(cloudPatch.stageService !== undefined ? { stageService: cloudPatch.stageService } : {}),
        ...(cloudPatch.prodService !== undefined ? { prodService: cloudPatch.prodService } : {}),
      };
    }
    const res = await callAppTool('app_save_settings', payload);
    if (res.isError) {
      const errMsg =
        (res.content?.[0] as { text?: string } | undefined)?.text ||
        'Could not link cloud resource.';
      showToast(errMsg);
      return;
    }
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, {
        allowWorkspaceSwitch: true,
      });
      ensureSettingsDraft(true);
    }
    const label = target === 'stage' ? 'Staging' : 'Production';
    if (opts.keepExistingUrl && cleanSvc) {
      showToast(`Linked ${cleanSvc} as ${label} while keeping your custom domain.`);
    } else if (opts.clearOpposite) {
      showToast(`Moved ${formatDisplayHost(cleanUrl) || cleanSvc} to ${label}.`);
    } else {
      showToast(`Linked ${formatDisplayHost(cleanUrl) || cleanSvc} as ${label}.`);
    }
  } catch (err) {
    showToast(formatMcpErrorForToast(err, 'Could not link cloud resource.'));
  } finally {
    cloudResourceBindingInFlight = '';
    refreshActiveCloudViews();
  }
}

async function unbindCloudUrl(target: 'stage' | 'prod') {
  if (cloudResourceBindingInFlight) return;
  cloudResourceBindingInFlight = `unbind::${target}`;
  confirmUnbindUrlTarget = '';
  pendingCloudBind = null;
  refreshActiveCloudViews();
  try {
    const payload: Record<string, unknown> =
      target === 'stage'
        ? { stageUrl: '', cloud: { stageService: '' } }
        : { prodUrl: '', cloud: { prodService: '' } };
    const res = await callAppTool('app_save_settings', payload);
    if (res.isError) {
      showToast('Could not unlink resource.');
      return;
    }
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, {
        allowWorkspaceSwitch: true,
      });
      ensureSettingsDraft(true);
    }
    showToast(
      target === 'stage'
        ? 'Unlinked Staging slot (live cloud service untouched).'
        : 'Unlinked Production slot (live cloud service untouched).',
    );
  } catch (err) {
    showToast(formatMcpErrorForToast(err, 'Could not unlink resource.'));
  } finally {
    cloudResourceBindingInFlight = '';
    refreshActiveCloudViews();
  }
}

async function disconnectCloudFromWorkspace(clearUrls = false) {
  confirmDisconnectCloudApp = false;
  confirmRevokeCloudAccount = '';
  pendingCloudBind = null;
  confirmUnbindUrlTarget = '';
  showManualGcpProject = false;
  showCreateGcpProject = false;
  showCustomGcpRegion = false;
  showAllCloudRegions = false;
  cloudReauthRequired = false;
  leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
  cloudResourcesError = '';
  const payload: Record<string, unknown> = {
    cloud: {
      gcpAccount: '',
      gcpProjectId: '',
      gcpRegion: '',
      stageService: '',
      prodService: '',
    },
  };
  if (clearUrls) {
    payload.stageUrl = '';
    payload.prodUrl = '';
  }
  const res = await callAppTool('app_save_settings', payload);
  if (res.isError) {
    showToast('Could not disconnect Google Cloud from this app.');
    refreshActiveCloudViews();
    return;
  }
  if (res.structuredContent) {
    applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, {
      allowWorkspaceSwitch: true,
    });
    ensureSettingsDraft(true);
  }
  disconnectAlsoClearUrls = false;
  showToast(
    clearUrls
      ? 'Disconnected Google Cloud and cleared bound URLs for this app (local gcloud sign-in kept).'
      : 'Disconnected Google Cloud from this app (local gcloud sign-in kept for other apps).',
  );
  refreshActiveCloudViews();
}

async function applyCompletedCloudLoginResult(data: CloudAuthResult, fallbackAccount = '') {
  cloudGcloudInstalled = data.gcloudInstalled !== false;
  if (Array.isArray(data.accounts)) {
    cloudAccounts = data.accounts;
    cloudAccountsLoaded = true;
  }
  if (data.status === 'cancelled') {
    leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
    showToast('Cancelled Google Cloud sign-in.');
    return;
  }
  if (data.ok) {
    const signedIn = data.signedInAccount || data.account || fallbackAccount;
    const d = ensureSettingsDraft();
    const prevAccount = (d?.gcpAccount || snapshot?.stack.cloud?.gcpAccount || '').trim();
    const prevProjectId = (d?.gcpProjectId || snapshot?.stack.cloud?.gcpProjectId || '').trim();
    const projects = Array.isArray(data.projects) ? data.projects : [];
    if (signedIn && Array.isArray(data.projects)) {
      cloudProjectsByAccount[signedIn] = projects;
    }
    // Never carry over another Google account's project ID when switching to a different account
    const sameAccount = Boolean(signedIn && prevAccount && signedIn === prevAccount);
    const projectStillOwned = Boolean(
      prevProjectId && projects.some((p) => p.projectId === prevProjectId),
    );
    let nextProjId = sameAccount || projectStillOwned ? prevProjectId : '';
    if (!nextProjId && projects.length === 1) {
      nextProjId = projects[0].projectId;
    }
    if (d && signedIn) {
      d.gcpAccount = signedIn;
      d.gcpProjectId = nextProjId;
    }
    cloudReauthRequired = Boolean(data.reauthRequired);
    cloudAuthError = data.projectsError || '';
    cloudResourcesError = '';
    pendingCloudBind = null;
    if (signedIn) {
      purgeCloudResourcesForAccount(signedIn);
      // Persist the newly connected account immediately so reloads never lose it
      await saveCloudIdentityOnly(signedIn, nextProjId, d?.gcpRegion || '', { silent: true });
      if (!Array.isArray(data.projects)) {
        await loadCloudProjects(signedIn, true);
      }
      const resolvedProjects = cloudProjectsByAccount[signedIn] || projects;
      if (resolvedProjects.length === 0 && !cloudReauthRequired) {
        showCreateGcpProject = true;
        showToast(`Connected ${signedIn}. No GCP projects yet — create one below or click Connect.`);
      } else {
        showToast(data.message || `Connected and saved ${signedIn}.`);
      }
      if (nextProjId && !cloudReauthRequired) {
        void loadCloudResources(signedIn, nextProjId, d?.gcpRegion || '', true);
      }
    } else {
      showToast(data.message || 'Signed in Google account.');
    }
  } else {
    cloudReauthRequired = Boolean(data.reauthRequired);
    cloudAuthError = data.error || 'Google Cloud sign-in did not complete.';
    showToast(cloudAuthError);
  }
}

async function cancelCloudLogin() {
  cloudLoginPollToken += 1;
  cloudLoginInFlight = false;
  cloudLoginAuthUrl = '';
  leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
  refreshActiveCloudViews();
  try {
    await callAppTool('app_cloud_auth', { action: 'cancel_login' });
  } catch {
    // ignore transport hiccup on cancel
  }
  showToast('Cancelled Google Cloud sign-in.');
}

async function revokeCloudAccount(account: string) {
  const clean = String(account || '').trim();
  if (!clean || cloudRevokeInFlight) return;
  cloudRevokeInFlight = true;
  confirmRevokeCloudAccount = '';
  leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
  refreshActiveCloudViews();
  try {
    const res = await callAppTool('app_cloud_auth', {
      action: 'revoke_account',
      account: clean,
    });
    const data = (res.structuredContent as { cloudAuthResult?: CloudAuthResult } | undefined)
      ?.cloudAuthResult;
    if (data) {
      cloudGcloudInstalled = data.gcloudInstalled !== false;
      if (Array.isArray(data.accounts)) {
        cloudAccounts = data.accounts;
        cloudAccountsLoaded = true;
      }
      if (data.ok) {
        delete cloudProjectsByAccount[clean];
        cloudProjectsAttempted.delete(clean);
        purgeCloudResourcesForAccount(clean);
        cloudReauthRequired = false;
        cloudResourcesError = '';
        pendingCloudBind = null;
        const d = ensureSettingsDraft();
        if (d && d.gcpAccount === clean) {
          d.gcpAccount = '';
          d.gcpProjectId = '';
          await saveCloudIdentityOnly('', '', d.gcpRegion || '', { silent: true });
        }
        showToast(data.message || `Removed ${clean} from local Google Cloud accounts.`);
      } else {
        cloudAuthError = data.error || `Could not remove ${clean}.`;
        showToast(cloudAuthError);
      }
    }
  } catch (err) {
    cloudAuthError = formatMcpErrorForToast(
      err,
      err instanceof Error ? err.message : `Could not remove ${clean}.`,
    );
    showToast(cloudAuthError);
  } finally {
    cloudRevokeInFlight = false;
    refreshActiveCloudViews();
  }
}

async function triggerCloudLogin(account = '') {
  if (cloudLoginInFlight) return;
  const myToken = ++cloudLoginPollToken;
  cloudLoginInFlight = true;
  cloudLoginAuthUrl = '';
  confirmRevokeCloudAccount = '';
  leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
  refreshActiveCloudViews();
  showToast('Opening Google sign-in in your browser…');
  try {
    const res = await callAppTool('app_cloud_auth', {
      action: 'login',
      ...(account ? { account } : {}),
    });
    if (myToken !== cloudLoginPollToken) return;
    const data = (res.structuredContent as { cloudAuthResult?: CloudAuthResult } | undefined)
      ?.cloudAuthResult;
    if (!data) {
      const firstBlock = res.content?.[0];
      const errMsg =
        (firstBlock && 'text' in firstBlock ? firstBlock.text : '') ||
        'Could not start Google Cloud sign-in.';
      cloudAuthError = errMsg;
      showToast(errMsg);
      return;
    }
    cloudGcloudInstalled = data.gcloudInstalled !== false;
    if (Array.isArray(data.accounts)) {
      cloudAccounts = data.accounts;
      cloudAccountsLoaded = true;
    }
    if (data.authUrl) {
      cloudLoginAuthUrl = data.authUrl;
    }

    if (data.status !== 'pending') {
      await applyCompletedCloudLoginResult(data, account);
      return;
    }

    const loginId = data.loginId || '';
    showToast(
      data.message ||
        'Complete Google sign-in in your browser — or copy the sign-in link for a clean browser profile.',
    );
    refreshActiveCloudViews();

    const pollDeadline = Date.now() + 310_000;
    while (myToken === cloudLoginPollToken && Date.now() < pollDeadline) {
      await new Promise((r) => window.setTimeout(r, 2000));
      if (myToken !== cloudLoginPollToken) return;

      const pollRes = await callAppTool('app_cloud_auth', {
        action: 'login_status',
        ...(loginId ? { loginId } : {}),
      });
      if (myToken !== cloudLoginPollToken) return;

      const pollData = (
        pollRes.structuredContent as { cloudAuthResult?: CloudAuthResult } | undefined
      )?.cloudAuthResult;
      if (pollData?.authUrl && pollData.authUrl !== cloudLoginAuthUrl) {
        cloudLoginAuthUrl = pollData.authUrl;
        refreshActiveCloudViews();
      }
      if (!pollData || pollData.status === 'pending') {
        continue;
      }
      if (pollData.status === 'idle') {
        break;
      }
      await applyCompletedCloudLoginResult(pollData, account);
      return;
    }

    if (myToken === cloudLoginPollToken) {
      cloudAuthError = 'Google sign-in timed out in browser. Click "+ Add" to try again.';
      showToast(cloudAuthError);
    }
  } catch (err) {
    if (myToken === cloudLoginPollToken) {
      const errMsg = formatMcpErrorForToast(
        err,
        err instanceof Error ? err.message : 'Google Cloud sign-in did not complete.',
      );
      cloudAuthError = errMsg;
      showToast(errMsg);
    }
  } finally {
    if (myToken === cloudLoginPollToken) {
      cloudLoginInFlight = false;
      cloudLoginAuthUrl = '';
      refreshActiveCloudViews();
    }
  }
}

async function createCloudProjectAndSave(account: string, projectId: string, projectName: string) {
  if (cloudCreateProjectInFlight) return;
  const cleanAcct = account.trim();
  const cleanId = projectId.trim().toLowerCase();
  if (!cleanAcct) {
    showToast('Select or add a Google account first.');
    return;
  }
  if (!cleanId) {
    showToast('Enter a GCP Project ID (e.g. my-app-prod).');
    return;
  }
  cloudCreateProjectInFlight = true;
  leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
  refreshActiveCloudViews();
  showToast(`Creating GCP project "${cleanId}"…`);
  try {
    const res = await callAppTool('app_cloud_auth', {
      action: 'create_project',
      account: cleanAcct,
      projectId: cleanId,
      projectName: projectName.trim() || cleanId,
    });
    const data = (res.structuredContent as { cloudAuthResult?: CloudAuthResult } | undefined)
      ?.cloudAuthResult;
    if (data?.ok) {
      const createdId = data.createdProjectId || cleanId;
      if (Array.isArray(data.projects)) {
        cloudProjectsByAccount[cleanAcct] = data.projects;
      }
      const d = ensureSettingsDraft();
      if (d) {
        d.gcpAccount = cleanAcct;
        d.gcpProjectId = createdId;
      }
      showCreateGcpProject = false;
      newGcpProjectIdDraft = '';
      await saveCloudIdentityOnly(cleanAcct, createdId, d?.gcpRegion || '', { silent: true });
      showToast(`Created and saved GCP project "${createdId}".`);
    } else {
      cloudReauthRequired = Boolean(data?.reauthRequired);
      const firstBlock = res.content?.[0];
      const fallbackText = firstBlock && 'text' in firstBlock ? firstBlock.text : '';
      cloudAuthError =
        data?.error || fallbackText || `Could not create GCP project "${cleanId}".`;
      showToast(cloudAuthError);
    }
  } catch (err) {
    cloudAuthError = formatMcpErrorForToast(
      err,
      `Could not create GCP project "${cleanId}".`,
    );
    showToast(cloudAuthError);
  } finally {
    cloudCreateProjectInFlight = false;
    refreshActiveCloudViews();
  }
}

function suggestGcpProjectId(projectName: string): string {
  const base = String(projectName || 'my-app')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 22);
  const suffix = Math.floor(1000 + Math.random() * 9000);
  const candidate = `${base || 'pg-app'}-${suffix}`;
  return candidate.length < 6 ? `pg-app-${suffix}` : candidate.slice(0, 30);
}

async function saveCloudIdentityOnly(
  gcpAccount: string,
  gcpProjectId: string,
  gcpRegion: string,
  opts: { silent?: boolean } = {},
) {
  const cleanAcct = gcpAccount.trim();
  const cleanProj = gcpProjectId.trim();
  const cleanReg = gcpRegion.trim();
  const res = await callAppTool('app_save_settings', {
    cloud: {
      gcpAccount: cleanAcct,
      gcpProjectId: cleanProj,
      gcpRegion: cleanReg,
    },
  });
  if (res.isError) {
    const errMsg =
      (res.content?.[0] as { text?: string } | undefined)?.text || 'Could not save Cloud identity.';
    if (!opts.silent) showToast(errMsg);
    return;
  }
  if (res.structuredContent) {
    applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, {
      allowWorkspaceSwitch: true,
    });
    ensureSettingsDraft(true);
  }
  if (!opts.silent) {
    if (cleanAcct && !cleanProj) {
      showToast(`Saved Google account (${cleanAcct}). Create or pick a GCP project when ready.`);
    } else if (cleanAcct && cleanProj) {
      showToast(`Saved ${cleanAcct} → ${cleanProj} for this workspace.`);
    } else {
      showToast('Saved workspace Google Cloud settings.');
    }
  }
  if (!res.structuredContent) {
    refreshActiveCloudViews();
  }
}

function buildCloudSetupPrompt(provider: 'firebase' | 'cloudrun'): string {
  const ws = snapshot?.workspace || '';
  const d = ensureSettingsDraft();
  const acct = (d?.gcpAccount ?? snapshot?.stack.cloud?.gcpAccount ?? '').trim();
  const proj = (d?.gcpProjectId ?? snapshot?.stack.cloud?.gcpProjectId ?? '').trim();
  const reg = (d?.gcpRegion ?? snapshot?.stack.cloud?.gcpRegion ?? '').trim();
  const stageSvc = (d?.stageService ?? snapshot?.stack.cloud?.stageService ?? '').trim();
  const prodSvc = (d?.prodService ?? snapshot?.stack.cloud?.prodService ?? '').trim();
  const linkedJobs = snapshot?.stack.cloud?.linkedJobs || [];
  const linkedDbs = snapshot?.stack.cloud?.linkedDatabases || [];
  const linkedSites = snapshot?.stack.cloud?.linkedHostingSites || [];
  const providerDesc =
    provider === 'firebase'
      ? 'Firebase Hosting (or Firebase App Hosting if SSR) with preview channels and live deployment'
      : 'Google Cloud Run deployment (staging preview + production)';

  if (acct || proj || reg || stageSvc || prodSvc || linkedJobs.length > 0 || linkedDbs.length > 0) {
    const parts: string[] = [];
    if (acct) parts.push(`--account=${acct}`);
    if (proj) parts.push(`--project=${proj}`);
    if (reg) parts.push(`--region=${reg}`);
    if (provider === 'cloudrun' && stageSvc) parts.push(`staging service=${stageSvc}`);
    if (provider === 'cloudrun' && prodSvc) parts.push(`production service=${prodSvc}`);
    if (linkedJobs.length > 0) parts.push(`linked jobs=${linkedJobs.join(',')}`);
    if (linkedDbs.length > 0) parts.push(`linked databases=${linkedDbs.join(',')}`);
    if (linkedSites.length > 0) parts.push(`linked hosting sites=${linkedSites.join(',')}`);
    return (
      `Please help me set up ${providerDesc} for \`${ws}\` using ONLY these workspace-scoped Google Cloud targets: ${parts.join(', ')}. ` +
      `IMPORTANT: NEVER run \`gcloud config set account\` or \`gcloud config set project\` globally—always pass explicit \`--account\` / \`--project\` / \`--region\` flags (or per-command \`CLOUDSDK_*\` env vars) so other open workspaces stay isolated. ` +
      `SHARED PROJECT GUARDRAIL: NEVER touch, modify, rotate, or overwrite any unlinked sibling Cloud Run services, Cloud Run Jobs, Firebase Hosting sites, Cloud SQL databases, or Firestore databases in this project. ` +
      `${stageSvc || prodSvc ? 'Reuse the existing linked Cloud Run service(s) above instead of creating duplicate services. ' : ''}` +
      `Then wire the deploy commands, URLs, and \`cloud\` settings into PipeGravity via \`configure_pipegravity\`.`
    );
  }

  return (
    `Please help me set up ${providerDesc} for \`${ws}\`. ` +
    `IMPORTANT: NEVER assume or reuse a Google account or GCP project from other workspaces, global \`gcloud config\`, or prior chat context. ` +
    `First ask me which Google account to use (offering to sign in a new account via \`gcloud auth login --no-activate\`), which GCP project ID, and which region to use for THIS workspace—without mutating global \`gcloud config\`. ` +
    `Once confirmed, persist \`cloud: { gcpAccount, gcpProjectId, gcpRegion }\`, deploy commands, and URLs into PipeGravity via \`configure_pipegravity\`.`
  );
}

function renderCompactCloudIdentityPicker(
  savedCloud?: { gcpAccount?: string; gcpProjectId?: string; gcpRegion?: string },
): string {
  const acct = (savedCloud?.gcpAccount ?? '').trim();
  const proj = (savedCloud?.gcpProjectId ?? '').trim();
  const summary = acct && proj ? `${acct} · ${proj}` : acct ? acct : 'No account linked';

  return `
    <div class="pg-pub-url-row" style="padding:6px 10px;background:var(--pg-bg-elevated);border-radius:8px;">
      <div style="min-width:0;">
        <div class="pg-subtitle" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(summary)}">
          ${escapeHtml(summary)}
        </div>
      </div>
      <button id="pub-cloud-open-settings" class="pg-pub-link-btn" style="font-size:11px;white-space:nowrap;" type="button">
        ${acct ? 'Change →' : 'Link account →'}
      </button>
    </div>
  `;
}

function ensureSettingsDraft(forceSync = false): SettingsFormDraft | null {
  if (!snapshot) return null;
  if (forceSync || !settingsDraft || settingsDraft.workspace !== snapshot.workspace) {
    const s = snapshot.stack;
    settingsDraft = {
      workspace: snapshot.workspace,
      projectName: s.projectName,
      devCommand: s.devCommand,
      devPort: s.devPort,
      baseBranch: s.baseBranch || 'main',
      githubAccount: s.githubAccount || '',
      stageUrl: s.stageUrl,
      prodUrl: s.prodUrl,
      gcpAccount: s.cloud?.gcpAccount || '',
      gcpProjectId: s.cloud?.gcpProjectId || '',
      gcpRegion: s.cloud?.gcpRegion || '',
      stageService: s.cloud?.stageService || '',
      prodService: s.cloud?.prodService || '',
      fastCheck: s.gates.fastCheck,
      fullVerify: s.gates.fullVerify,
      e2eTest: s.gates.e2eTest,
      stageE2e: s.gates.stageE2e,
      deployStage: s.gates.deployStage,
      deployStageFast: s.gates.deployStageFast,
      deployProd: s.gates.deployProd,
      rollbackProd: s.gates.rollbackProd,
      gitSync: s.gates.gitSync,
    };
  }
  return settingsDraft;
}

function captureCurrentSettingsInputs() {
  if (!settingsDraft) return;
  const readInput = (id: string): string | null => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    return el ? el.value.trim() : null;
  };
  const wsInp = readInput('set-workspace');
  if (wsInp !== null && wsInp.length > 0) settingsDraft.workspace = wsInp;
  const proj = readInput('set-project');
  if (proj !== null) settingsDraft.projectName = proj;
  const cmd = readInput('set-dev-cmd');
  if (cmd !== null) settingsDraft.devCommand = cmd;
  const port = readInput('set-dev-port');
  if (port !== null) settingsDraft.devPort = Number(port) || 5173;
  const branch = readInput('set-base-branch');
  if (branch !== null) settingsDraft.baseBranch = branch || 'main';
  const ghAcct = readInput('set-gh-account');
  if (ghAcct !== null) settingsDraft.githubAccount = ghAcct;

  const fast = readInput('set-g-fast');
  if (fast !== null) settingsDraft.fastCheck = fast;
  const verify = readInput('set-g-verify');
  if (verify !== null) settingsDraft.fullVerify = verify;
  const e2eLoc = readInput('set-g-e2e-local');
  if (e2eLoc !== null) settingsDraft.e2eTest = e2eLoc;
  const e2eStg = readInput('set-g-e2e');
  if (e2eStg !== null) settingsDraft.stageE2e = e2eStg;

  const stgUrl = readInput('set-stage-url');
  if (stgUrl !== null) settingsDraft.stageUrl = stgUrl;
  const prdUrl = readInput('set-prod-url');
  if (prdUrl !== null) settingsDraft.prodUrl = prdUrl;
  const gcpAcct = readInput('set-gcp-account');
  if (gcpAcct !== null) settingsDraft.gcpAccount = gcpAcct;
  const gcpProj = readInput('set-gcp-project');
  if (gcpProj !== null && gcpProj !== '__manual__') settingsDraft.gcpProjectId = gcpProj;
  const gcpReg = readInput('set-gcp-region');
  if (gcpReg !== null && gcpReg !== '__custom__') settingsDraft.gcpRegion = gcpReg;
  const stgCmd = readInput('set-g-stage');
  if (stgCmd !== null) settingsDraft.deployStage = stgCmd;
  const prdCmd = readInput('set-g-prod');
  if (prdCmd !== null) settingsDraft.deployProd = prdCmd;
  const rbCmd = readInput('set-g-rollback');
  if (rbCmd !== null) settingsDraft.rollbackProd = rbCmd;
}

/* Streamlined 3-Scope Settings Sidebar (Preview · GitHub · Cloud / Keyless WIF) */
function renderSettingsDrawer() {
  if (!snapshot) return;
  const s = snapshot.stack;
  const g = snapshot.git;
  const ed = snapshot.envDoctor;
  const run = snapshot.currentRun;
  const isRunning = run?.status === 'running';
  const allowMsg = canSendMessage();
  const body = $('drawer-settings-body');
  const repoUrl = snapshot.upstreamRepoUrl || 'https://github.com/rbaccaro/pipegravity';
  const draft = ensureSettingsDraft()!;

  if (!publishRepoNameDraft) {
    publishRepoNameDraft = s.projectName;
  }

  const canAccessHostingTab =
    ciStatusCache?.workspace === snapshot.workspace &&
    ciStatusCache?.releaseState?.canAdminRepo === true;
  if (settingsScope === 'hosting' && !canAccessHostingTab) {
    settingsScope = 'general';
  }
  SETTINGS_SCOPES.forEach((sc) => {
    const btn = document.getElementById(`scope-tab-${sc}`);
    if (btn) {
      if (sc === 'hosting') {
        btn.style.display = canAccessHostingTab ? '' : 'none';
      }
      const isAct = sc === settingsScope;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    }
  });
  const subEl = document.getElementById('drawer-settings-subtitle');
  if (subEl) subEl.textContent = SCOPE_TAGLINES[settingsScope];

  const saveSettings = async (exportToRepo: boolean) => {
    captureCurrentSettingsInputs();
    const d = ensureSettingsDraft()!;
    const workspaceChanged = Boolean(d.workspace && d.workspace !== snapshot?.workspace);
    const res = await callAppTool('app_save_settings', {
      ...(workspaceChanged ? { newWorkspacePath: d.workspace } : {}),
      projectName: workspaceChanged ? undefined : d.projectName,
      devCommand: workspaceChanged ? undefined : d.devCommand,
      devPort: workspaceChanged ? undefined : Number(d.devPort) || 5173,
      baseBranch: workspaceChanged ? undefined : d.baseBranch || 'main',
      githubAccount: workspaceChanged ? undefined : d.githubAccount,
      stageUrl: workspaceChanged ? undefined : d.stageUrl,
      prodUrl: workspaceChanged ? undefined : d.prodUrl,
      cloud: workspaceChanged
        ? undefined
        : {
            gcpAccount: d.gcpAccount,
            gcpProjectId: d.gcpProjectId,
            gcpRegion: d.gcpRegion,
            stageService: d.stageService,
            prodService: d.prodService,
          },
      gates: workspaceChanged
        ? undefined
        : {
            fastCheck: d.fastCheck,
            fullVerify: d.fullVerify,
            e2eTest: d.e2eTest,
            deployStage: d.deployStage,
            deployStageFast: d.deployStageFast,
            stageE2e: d.stageE2e,
            gitSync: d.gitSync,
            deployProd: d.deployProd,
            rollbackProd: d.rollbackProd,
          },
      exportToRepo,
    });
    if (res.isError) {
      const errMsg =
        (res.content?.[0] as { text?: string } | undefined)?.text || 'Could not save settings.';
      showToast(errMsg);
      return;
    }
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, {
        allowWorkspaceSwitch: true,
      });
      ensureSettingsDraft(true);
      renderSettingsDrawer();
      showToast(
        workspaceChanged
          ? `Switched folder to ${formatDisplayProjectName(snapshot?.stack.projectName || d.workspace)}`
          : exportToRepo
            ? 'Saved & exported .pipegravity.json.'
            : 'Saved settings.',
      );
    }
  };

  /* ---------------- SCOPE 1: GENERAL (Current App, Live Preview, API Keys, Auto-Fix) ---------------- */
  const isRepoAdmin =
    !g.remoteUrl ||
    (ciStatusCache?.workspace === snapshot.workspace && ciStatusCache?.releaseState?.canAdminRepo === true);

  if (settingsScope === 'general') {
    const hasAnyEnv = ed.hasExample || ed.envFilesFound.length > 0;
    const envCountLabel = ed.hasExample
      ? `${ed.configuredCount}/${ed.requiredCount} Ready`
      : ed.envFilesFound.length > 0
        ? `${ed.detectedKeyCount ?? ed.setCount ?? 0} Key${(ed.detectedKeyCount ?? ed.setCount ?? 0) === 1 ? '' : 's'} in .env`
        : 'None needed ✓';

    body.innerHTML = `
      <div class="pg-subcard">
        <div class="pg-card-head">
          <div style="min-width:0;">
            <div style="display:flex;align-items:center;gap:6px;">
              <span class="pg-logo-dot"></span>
              <strong style="font-size:13px;">${escapeHtml(formatDisplayProjectName(s.projectName))}</strong>
            </div>
            <div class="pg-subtitle" style="font-family:var(--pg-mono);font-size:11px;margin-top:2px;">${escapeHtml(formatShortFolderPath(snapshot.workspace))}</div>
          </div>
          <span class="pg-badge">${escapeHtml(formatFriendlyStackLabel(s.framework))}</span>
        </div>
        <div class="pg-actions-row">
          <button id="pop-btn-change-folder" class="pg-btn ${snapshot.isPluginRepo ? 'primary' : ''}" type="button">${ICONS.folder} Switch App…</button>
          <button id="pop-btn-new-project" class="pg-btn" type="button">${ICONS.plus} New App</button>
          <button id="btn-reveal-folder" class="pg-file-chip" type="button">Reveal Folder ↗</button>
        </div>
        ${
          isRepoAdmin
            ? `<details class="pg-details" style="margin-top:2px;">
          <summary>Rename App</summary>
          <div class="pg-actions-row" style="gap:6px;">
            <input id="set-project" class="pg-input" style="flex:1;" type="text" value="${escapeHtml(draft.projectName)}" aria-label="App Name" />
            <button id="btn-save-app-name" class="pg-btn primary" type="button">Save</button>
          </div>
        </details>`
            : ''
        }
      </div>

      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;display:inline-flex;align-items:center;gap:6px;">Live Preview <span class="pg-badge" style="font-size:9.5px;font-weight:500;">${s.stageUrl || s.prodUrl ? 'Local UI → Remote API' : 'Pure local preview'}</span></strong>
          <span class="pg-badge ${snapshot.preview.running ? 'success' : snapshot.preview.starting ? 'warning' : ''}">
            ${snapshot.isPluginRepo && !snapshot.preview.devCommand ? 'Plugin Repo' : snapshot.preview.running ? 'Live' : snapshot.preview.starting ? 'Starting…' : 'Stopped'}
          </span>
        </div>
        <div class="pg-subtitle">Updates automatically beside your chat.</div>
        ${
          !snapshot.isPluginRepo || snapshot.preview.devCommand
            ? `<div class="pg-actions-row">
                 <button id="set-btn-toggle-srv" class="pg-btn ${snapshot.preview.running ? '' : 'primary'}" type="button">
                   ${snapshot.preview.running ? 'Stop' : `${ICONS.play} Start`}
                 </button>
                 <button id="set-btn-restart-srv" class="pg-btn" type="button">${ICONS.reload} Restart</button>
                 <button id="set-btn-preview-theme" class="pg-btn" type="button">${ICONS.moonSun} ${previewDarkTheme ? 'Light' : 'Dark'}</button>
               </div>`
            : ''
        }
      </div>

      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">API Keys (.env)</strong>
          <span class="pg-badge ${ed.healthy ? 'success' : 'warning'}">${escapeHtml(envCountLabel)}</span>
        </div>
        <div class="pg-subtitle">
          ${
            !hasAnyEnv
              ? 'Your app doesn\'t require external API keys yet.'
              : ed.hasExample
                ? `Stored privately in local <code>.env</code> — PipeGravity never reads secret values.${
                    (ed.optionalEmptyKeys?.length || 0) > 0
                      ? ` (${ed.setCount ?? 0} set, ${ed.optionalEmptyKeys!.length} optional blank)`
                      : ''
                  }`
                : `Found ${escapeHtml(ed.envFilesFound.join(', '))} on your computer (key names only — zero secret reads).`
          }
        </div>
        ${
          Array.isArray(ed.unignoredEnvFiles) && ed.unignoredEnvFiles.length > 0
            ? `<div class="pg-diag-banner" role="alert" style="margin-top:4px;">
                 <div style="font-size:11px;font-weight:600;color:var(--pg-danger);">${ICONS.alert} ${escapeHtml(ed.unignoredEnvFiles.join(', '))} is not ignored by <code>.gitignore</code></div>
                 <button id="btn-fix-env-gitignore" class="pg-btn primary" style="align-self:flex-start;" type="button">Add .env to .gitignore</button>
               </div>`
            : ''
        }
        ${
          Array.isArray(ed.additionalEnvDirs) && ed.additionalEnvDirs.length > 0
            ? `<div class="pg-subtitle" style="font-size:11px;">Also found <code>.env</code> files in: ${ed.additionalEnvDirs.map((dir) => `<code>${escapeHtml(dir)}</code>`).join(', ')}</div>`
            : ''
        }
        ${
          ed.missingKeys.length > 0
            ? `<div class="pg-actions-row">
                <span class="pg-subtitle">Missing:</span>
                ${ed.missingKeys.map((k) => `<span class="pg-badge danger">${escapeHtml(k)}</span>`).join('')}
              </div>`
            : ''
        }
        ${
          ed.emptyKeys.length > 0
            ? `<div class="pg-actions-row">
                <span class="pg-subtitle">Needs value:</span>
                ${ed.emptyKeys.map((k) => `<span class="pg-badge warning">${escapeHtml(k)}</span>`).join('')}
              </div>`
            : ''
        }
        <div class="pg-actions-row">
          ${
            ed.hasExample && ed.envFilesFound.length === 0
              ? `<button id="btn-init-env" class="pg-btn primary" type="button">Create &amp; Open .env</button>`
              : ed.hasExample && ed.missingKeys.length > 0
                ? `<button id="btn-init-env" class="pg-btn primary" type="button">Add ${ed.missingKeys.length} Key(s)</button>`
                : !ed.hasExample && ed.envFilesFound.length > 0
                  ? `<button id="btn-init-env" class="pg-btn" type="button">Save Key Template</button>`
                  : !hasAnyEnv
                    ? `<button id="btn-init-env" class="pg-btn" type="button">+ Create .env</button>`
                    : ''
          }
          ${ed.primaryEnvFileUri ? `<button id="btn-open-env-file" class="pg-btn ${!ed.healthy ? 'primary' : ''}" type="button">Open .env ↗</button>` : ''}
          ${hasAnyEnv ? `<button id="btn-refresh-env" class="pg-btn" type="button">Re-Scan</button>` : ''}
          ${ed.exampleFileUri ? `<button id="btn-open-env-example" class="pg-file-chip" type="button">.env.example ↗</button>` : ''}
          ${!ed.healthy && allowMsg ? `<button id="btn-ask-env-help" class="pg-btn" type="button">${ICONS.sparkles} Ask Agent</button>` : ''}
        </div>
      </div>

      ${
        isRepoAdmin
          ? `<div class="pg-subcard" data-advanced-settings="preview">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Advanced Settings</strong>
          <span class="pg-badge" style="font-size:9.5px;font-weight:500;">Admin</span>
        </div>
        <details class="pg-details" data-preview-details="server">
          <summary style="font-size:10.5px;">Server Config</summary>
          <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
            <div class="pg-field-grid">
              <label class="pg-field-label">Start Command
                <input id="set-dev-cmd" class="pg-input mono" type="text" value="${escapeHtml(draft.devCommand)}" />
              </label>
              <label class="pg-field-label">Preview Port
                <input id="set-dev-port" class="pg-input mono" type="number" value="${draft.devPort}" />
              </label>
              <label class="pg-field-label">Fast Check Command (optional)
                <input id="set-g-fast" class="pg-input mono" type="text" placeholder="npm run lint" value="${escapeHtml(draft.fastCheck)}" />
              </label>
            </div>
            <div class="pg-actions-row">
              <button id="btn-save-settings" class="pg-btn primary" type="button">Save</button>
              <button id="btn-export-config" class="pg-btn" type="button">Export JSON</button>
              <button id="btn-reset-settings" class="pg-btn" ${!snapshot.hasLocalOverrides ? 'disabled' : ''} type="button">Reset</button>
              ${s.hasConfigFile && s.configFileUri ? `<button id="btn-open-config-file" class="pg-file-chip" type="button">.pipegravity.json ↗</button>` : ''}
            </div>
          </div>
        </details>
      </div>`
          : ''
      }
    `;

    document.getElementById('pop-btn-change-folder')?.addEventListener('click', () => {
      openDrawer(null);
      manualFolderOverlayMode = 'choose';
      const parentCand = snapshot?.workspace
        ? snapshot.workspace.replace(/[\\/][^\\/]+$/, '')
        : snapshot?.suggestedParentDir || undefined;
      void loadFolderBrowser(parentCand || undefined, 'open_existing');
    });

    document.getElementById('pop-btn-new-project')?.addEventListener('click', () => {
      openDrawer(null);
      manualFolderOverlayMode = 'create';
      folderBrowserTarget = null;
      renderUnboundProjectOverlay();
    });

    document.getElementById('btn-reveal-folder')?.addEventListener('click', () => {
      void revealWorkspaceFolder();
    });

    document.getElementById('set-btn-toggle-srv')?.addEventListener('click', () => {
      void startOrTogglePreview();
    });
    document.getElementById('set-btn-restart-srv')?.addEventListener('click', () => {
      void startOrTogglePreview('restart');
    });
    document.getElementById('set-btn-preview-theme')?.addEventListener('click', () => {
      previewDarkTheme = !previewDarkTheme;
      postToPreviewBridge({ cmd: 'set-theme', theme: previewDarkTheme ? 'dark' : 'light' });
      renderSettingsDrawer();
      showToast(`Preview set to ${previewDarkTheme ? 'Dark' : 'Light'} mode.`);
    });

    document.getElementById('btn-init-env')?.addEventListener('click', async () => {
      const res = await callAppTool('app_init_env');
      const data = res.structuredContent as
        | {
            envInitResult?: { ok: boolean; envFileUri?: string | null; message?: string; error?: string };
            envDoctor?: PipeGravitySnapshot['envDoctor'];
          }
        | undefined;
      if (data?.envDoctor && snapshot) {
        snapshot.envDoctor = data.envDoctor;
        renderTopBarAndPreviewState();
        renderSettingsDrawer();
      }
      showToast(data?.envInitResult?.message || data?.envInitResult?.error || 'Updated .env.');
      if (data?.envInitResult?.envFileUri) void openWorkspaceFile(data.envInitResult.envFileUri);
    });

    document.getElementById('btn-refresh-env')?.addEventListener('click', async () => {
      const res = await callAppTool('app_env_doctor');
      const data = res.structuredContent as { envDoctor?: PipeGravitySnapshot['envDoctor'] } | undefined;
      if (data?.envDoctor && snapshot) {
        snapshot.envDoctor = data.envDoctor;
        renderTopBarAndPreviewState();
        renderSettingsDrawer();
        showToast('Re-scanned .env keys.');
      }
    });

    document.getElementById('btn-open-env-file')?.addEventListener('click', () => {
      if (ed.primaryEnvFileUri) void openWorkspaceFile(ed.primaryEnvFileUri);
    });
    document.getElementById('btn-open-env-example')?.addEventListener('click', () => {
      if (ed.exampleFileUri) void openWorkspaceFile(ed.exampleFileUri);
    });
    document.getElementById('btn-ask-env-help')?.addEventListener('click', () => {
      const needed = [...ed.missingKeys, ...ed.emptyKeys].slice(0, 12).join(', ');
      void sendPromptToAgent(
        `Please explain in plain English where I can get the missing API keys (${needed || 'listed in .env.example'}) for \`${snapshot?.workspace || ''}\` and which ones are required vs. optional for local preview.`,
        'Asked agent to explain missing API keys.',
      );
    });
    document.getElementById('btn-open-config-file')?.addEventListener('click', () => {
      if (s.configFileUri) void openWorkspaceFile(s.configFileUri);
    });

    document.getElementById('btn-fix-env-gitignore')?.addEventListener('click', async () => {
      const res = await callAppTool('app_github_collab', { action: 'fix_env_gitignore' });
      const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
      if (nextSnap) applySnapshot(nextSnap);
      const cr = nextSnap?.collabResult;
      showToast(cr?.ok ? cr.message || 'Updated .gitignore!' : cr?.error || 'Could not update .gitignore.');
    });

    document.getElementById('btn-save-app-name')?.addEventListener('click', () => void saveSettings(false));
    document.getElementById('btn-save-settings')?.addEventListener('click', () => void saveSettings(false));
    document.getElementById('btn-export-config')?.addEventListener('click', () => void saveSettings(true));
    document.getElementById('btn-reset-settings')?.addEventListener('click', async () => {
      const res = await callAppTool('app_save_settings', { resetOverrides: true });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
        renderSettingsDrawer();
        showToast('Reset to auto-detected defaults.');
      }
    });

    return;
  }

  /* ---------------- SCOPE 2: GITHUB (Cloud Backup, Account & Branches — De-Duplicated) ---------------- */
  if (settingsScope === 'github') {
    const showGitRun =
      Boolean(run) &&
      run?.step === 'git_sync' &&
      (run.status === 'running' || run.runId !== dismissedRunConsoleId);
    const pendingSyncCount = g.dirtyCount + g.aheadCount;
    const totalBehind = Math.max(g.behindCount || 0, g.baseBehindCount || 0);
    const defaultBranchName = s.baseBranch || g.defaultBranch || 'main';
    const onDefaultBranchGh =
      g.branch === defaultBranchName || g.branch === 'main' || g.branch === 'master';
    const remoteHostType = g.remoteHostType || (g.remoteUrl ? 'github' : 'none');
    const isNonGithubWebHost = remoteHostType === 'gitlab' || remoteHostType === 'bitbucket';
    const clickableRepoUrl =
      g.remoteWebUrl || (/^https?:\/\//i.test(g.remoteUrl || '') ? g.remoteUrl.replace(/\.git$/i, '') : '');
    const displayRepoHost = formatDisplayHost(clickableRepoUrl || g.remoteUrl).replace(/\.git$/i, '');

    const openGhDetailsBeforeRender = captureOpenDetailsSummaries(body);
    body.innerHTML = `
      ${renderGitInitOrIdentityBlock('ghscope')}

      ${
        g.isRepo
          ? `
        ${
          !isNonGithubWebHost
            ? `<div class="pg-subcard">
                  <div class="pg-card-head">
                    <strong style="font-size:12.5px;">Account</strong>
                    <div class="pg-actions-row" style="gap:4px;">
                      <span class="pg-badge ${draft.githubAccount ? 'success' : g.ghAuthenticated ? 'success' : 'warning'}">${draft.githubAccount ? 'Isolated ✓' : g.ghAuthenticated ? `@${escapeHtml(g.ghLogin || 'signed in')}` : 'Sign in needed'}</span>
                      <button id="btn-gh-refresh-accounts" class="pg-header-icon-btn" type="button" title="Refresh GitHub accounts" aria-label="Refresh GitHub accounts">${ICONS.reload}</button>
                    </div>
                  </div>
                  <select id="set-gh-account" class="pg-input mono" style="width:100%;height:28px;font-size:11.5px;" title="Auto-saves for this workspace only — never changes global gh auth">
                    <option value="">${g.ghAuthenticated ? `Default active gh (@${escapeHtml(g.ghLogin || 'auto')})` : 'No GitHub account signed in'}</option>
                    ${Array.from(
                      new Set([
                        ...(g.ghAccounts || []).map((a) => a.login),
                        ...(draft.githubAccount ? [draft.githubAccount] : []),
                      ]),
                    )
                      .map(
                        (login) =>
                          `<option value="${escapeHtml(login)}" ${login === draft.githubAccount ? 'selected' : ''}>@${escapeHtml(login)}</option>`,
                      )
                      .join('')}
                  </select>
                  <div class="pg-actions-row nowrap">
                    <button id="btn-gh-login-web" class="pg-btn" ${ghLoginInFlight ? 'disabled' : ''} type="button" title="Sign in to GitHub in your browser (requests workflow scope)">${ghLoginInFlight ? 'Waiting…' : '+ Add'}</button>
                    ${
                      draft.githubAccount
                        ? `<button id="btn-gh-req-disconnect" class="pg-btn" type="button" title="Unpin from this workspace only — keeps gh login on this computer">Unpin</button>`
                        : ''
                    }
                    ${
                      draft.githubAccount || g.ghLogin
                        ? `<button id="btn-gh-req-remove" class="pg-btn" ${ghLogoutInFlight ? 'disabled' : ''} type="button" title="Sign this account out of gh on this computer">Remove</button>`
                        : ''
                    }
                  </div>
                  ${
                    !g.ghInstalled
                      ? (() => {
                          const inst = getCliInstallCommand('gh', detectUiPlatform());
                          return `<div class="pg-subcard" style="background:var(--pg-bg-elevated);padding:7px 10px;gap:4px;">
                            <div class="pg-subtitle" style="font-size:11px;color:var(--pg-warning);">GitHub CLI (<code>gh</code>) is not installed on this computer.</div>
                            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                              <code style="font-size:10.5px;">${escapeHtml(inst.command)}</code>
                              <button class="pg-pub-link-btn" type="button" data-ext-url="${escapeHtml(inst.url)}">${escapeHtml(inst.label)} ↗</button>
                            </div>
                          </div>`;
                        })()
                      : ''
                  }
                  ${
                    ghLoginInFlight
                      ? `<div class="pg-subcard" style="background:var(--pg-bg-elevated);padding:8px 10px;gap:6px;">
                           <div class="pg-card-head">
                             <strong style="font-size:11.5px;">GitHub browser sign-in (workflow scope)</strong>
                             <button id="btn-gh-cancel-login" class="pg-btn" type="button" style="height:22px;font-size:10.5px;">Cancel</button>
                           </div>
                           ${
                             ghLoginCode
                               ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                                    <span class="pg-subtitle" style="font-size:11px;">One-time code:</span>
                                    <code style="font-size:13px;font-weight:700;letter-spacing:0.06em;">${escapeHtml(ghLoginCode)}</code>
                                    <button id="btn-gh-copy-code" class="pg-btn" type="button" style="height:22px;font-size:10.5px;">Copy</button>
                                    ${ghLoginUrl ? `<button class="pg-pub-link-btn" type="button" data-ext-url="${escapeHtml(ghLoginUrl)}">Open GitHub ↗</button>` : ''}
                                  </div>`
                               : `<div class="pg-subtitle" style="font-size:11px;">Requesting one-time code from GitHub…</div>`
                           }
                         </div>`
                      : ''
                  }
                  ${
                    confirmDisconnectGhApp && draft.githubAccount
                      ? `<div class="pg-confirm-box">
                           <span>Unpin <strong>@${escapeHtml(draft.githubAccount)}</strong> from this workspace only? Your <code>gh</code> login stays signed in for other apps.</span>
                           <div class="pg-actions-row">
                             <button id="btn-gh-confirm-disconnect" class="pg-btn primary" type="button">Unpin Account</button>
                             <button id="btn-gh-cancel-disconnect" class="pg-btn" type="button">Cancel</button>
                           </div>
                         </div>`
                      : ''
                  }
                  ${
                    confirmRemoveGhAccount && (draft.githubAccount || g.ghLogin)
                      ? `<div class="pg-confirm-box">
                           <span>Sign <strong>@${escapeHtml(draft.githubAccount || g.ghLogin)}</strong> out of <code>gh</code> on this computer? Other accounts stay signed in.</span>
                           <div class="pg-actions-row">
                             <button id="btn-gh-confirm-remove" class="pg-btn danger" type="button">Remove (this computer)</button>
                             <button id="btn-gh-cancel-remove" class="pg-btn" type="button">Cancel</button>
                           </div>
                         </div>`
                      : ''
                  }
                </div>`
              : ''
          }
        <div class="pg-subcard">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">Repository</strong>
            <div class="pg-actions-row" style="gap:4px;">
              ${g.isFork ? '<span class="pg-badge">Fork</span>' : ''}
              <span class="pg-badge ${g.remoteUrl ? 'success' : ''}">${g.remoteUrl ? 'Linked ✓' : 'Not linked'}</span>
            </div>
          </div>
          ${
            g.remoteUrl
              ? showRemoteForm
                ? `<input id="remote-url-input" class="pg-input mono" style="width:100%;height:28px;font-size:11.5px;" type="text" placeholder="owner/repo or https://github.com/owner/repo" value="${escapeHtml(remoteUrlDraft || g.remoteUrl)}" />
                   <div class="pg-actions-row" style="justify-content:flex-start;flex-wrap:wrap;">
                     <button id="btn-save-remote-url" class="pg-btn primary" ${isRunning ? 'disabled' : ''} type="button">Save</button>
                     <button id="btn-cancel-remote-url" class="pg-btn" type="button">Cancel</button>
                   </div>`
                : `<input class="pg-input mono" style="width:100%;height:28px;font-size:11.5px;opacity:0.9;" type="text" readonly value="${escapeHtml(displayRepoHost)}" title="${escapeHtml(clickableRepoUrl || g.remoteUrl)}" />
                   <div class="pg-actions-row nowrap">
                     ${clickableRepoUrl ? `<button class="pg-btn" data-ext-url="${escapeHtml(clickableRepoUrl)}" type="button" title="Open on GitHub">Open ↗</button>` : ''}
                     ${isRepoAdmin ? `<button id="btn-toggle-remote-url" class="pg-btn" type="button">Change</button>` : ''}
                     ${isRepoAdmin ? `<button id="btn-req-disconnect-remote" class="pg-btn" type="button">Unlink</button>` : ''}
                     ${
                       !isNonGithubWebHost
                         ? g.isFork
                           ? `<button id="btn-sync-upstream" class="pg-btn" ${isRunning ? 'disabled' : ''} type="button">Sync</button>`
                           : `<button id="btn-fork-repo" class="pg-btn" type="button">Fork</button>`
                         : ''
                     }
                   </div>
                   ${
                     confirmDisconnectRemote
                       ? `<div class="pg-confirm-box">
                            <span>Unlink <strong>origin</strong> remote? Local files &amp; history stay safe.</span>
                            <div class="pg-actions-row">
                              <button id="btn-confirm-disconnect-remote" class="pg-btn danger" type="button">Unlink</button>
                              <button id="btn-cancel-disconnect-remote" class="pg-btn" type="button">Cancel</button>
                            </div>
                          </div>`
                       : ''
                   }
                   ${(() => {
                     const rsRole = ciStatusCache?.workspace === snapshot?.workspace ? ciStatusCache?.releaseState : undefined;
                     const showRepoAdmin = rsRole?.canAdminRepo === true;
                     const mismatchWarn = rsRole?.codeownersMismatch && rsRole?.codeownersWarning ? rsRole.codeownersWarning : '';
                     if (mismatchWarn) {
                       return `<div class="pg-diag-banner" role="alert" style="margin-top:6px;padding:6px 8px;font-size:10.5px;">${escapeHtml(mismatchWarn)}</div>`;
                     }
                     if (!showRepoAdmin) {
                       const permText =
                         typeof rsRole?.canAdminRepo !== 'boolean'
                           ? ciStatusLoading
                             ? 'Checking GitHub permissions…'
                             : g.ghAuthenticated
                               ? 'Could not verify GitHub Admin/Maintain permission yet. Click Refresh or reload PipeGravity if you just updated.'
                               : 'Connect your GitHub account to verify repo permissions and unlock admin options.'
                           : rsRole?.codeownersMismatch
                             ? rsRole.codeownersWarning || 'Listed in CODEOWNERS, but GitHub permission is too low.'
                             : `Your GitHub role (${rsRole?.roleLabel || 'Builder'}) does not include Admin/Maintain + CODEOWNERS ownership for rulesets or CI. To unlock: ask a repo Admin to grant Maintain or Admin under GitHub Settings → Collaborators & teams (and add you to .github/CODEOWNERS if present).`;
                       return `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:6px;padding:6px 8px;border-radius:6px;background:var(--pg-bg-elevated);border:1px solid var(--pg-border);font-size:10px;color:var(--pg-text-secondary);">
                         <span style="flex:1;min-width:0;line-height:1.35;">${escapeHtml(permText)}</span>
                         ${g.ghAuthenticated && !ciStatusLoading ? `<button id="btn-refresh-repo-perms" class="pg-pub-link-btn" type="button" style="flex-shrink:0;font-size:10px;">Refresh</button>` : ''}
                       </div>`;
                     }
                     return '';
                   })()}`
              : `
            <div class="pg-subtitle">${!g.ghAuthenticated ? 'Sign in with GitHub to create or connect a repository, open PRs, and unlock automated CI/CD.' : 'Not connected to a remote repository yet. Create a private GitHub repository or link an existing one.'}</div>
            <div class="pg-actions-row">
              ${
                !g.ghAuthenticated
                  ? `${allowMsg ? `<button id="btn-ask-gh-auth" class="pg-btn primary" type="button">${ICONS.github} Sign In with GitHub</button>` : `<button id="btn-toggle-publish" class="pg-btn primary" type="button">${ICONS.github} Sign In with GitHub</button>`}
                     <button id="btn-toggle-remote-url" class="pg-pub-link-btn" type="button" style="font-size:10.5px;">Use Git URL instead</button>`
                  : `<button id="btn-toggle-publish" class="pg-btn primary" type="button">${ICONS.github} Create GitHub Repo</button>
                     <button id="btn-toggle-remote-url" class="pg-btn" type="button">${ICONS.branch} Connect Git URL</button>`
              }
            </div>
            ${
              showRemoteForm
                ? `<div class="pg-field-grid" style="padding-top:4px;">
                     <label class="pg-field-label">Git Remote URL (origin)
                       <input id="remote-url-input" class="pg-input mono" type="text" placeholder="owner/repo or https://github.com/owner/repo" value="${escapeHtml(remoteUrlDraft)}" />
                     </label>
                     <div class="pg-actions-row">
                       <button id="btn-save-remote-url" class="pg-btn primary" ${isRunning ? 'disabled' : ''} type="button">Connect Remote</button>
                       <button id="btn-cancel-remote-url" class="pg-btn" type="button">Cancel</button>
                     </div>
                   </div>`
                : ''
            }
            ${
              showPublishForm
                ? `<div class="pg-field-grid" style="padding-top:4px;">
                     <label class="pg-field-label">Repository Name
                       <input id="pub-repo-name" class="pg-input mono" type="text" value="${escapeHtml(publishRepoNameDraft)}" />
                     </label>
                     <label class="pg-field-label">Visibility
                       <select id="pub-repo-vis" class="pg-input">
                         <option value="private" ${publishVisibilityDraft === 'private' ? 'selected' : ''}>Private (Recommended)</option>
                         <option value="public" ${publishVisibilityDraft === 'public' ? 'selected' : ''}>Public</option>
                       </select>
                     </label>
                     <button id="btn-confirm-publish" class="pg-btn primary" ${!g.ghAuthenticated || isRunning ? 'disabled' : ''} type="button">Create Repo &amp; Push</button>
                   </div>`
                : ''
            }`
          }
        </div>
        <div class="pg-subcard">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;display:inline-flex;align-items:center;gap:6px;">${ICONS.branch}<span>Branch</span></strong>
              <div class="pg-actions-row" style="gap:4px;">
                ${
                  g.remoteUrl
                    ? pendingSyncCount === 0 && totalBehind === 0
                      ? `<span class="pg-badge success">✓ Synced</span>`
                      : ''
                    : onDefaultBranchGh
                      ? `<span class="pg-badge warning">Protected</span>`
                      : ''
                }
                ${
                  g.remoteUrl
                    ? `<button id="btn-gh-fetch-remotes" class="pg-header-icon-btn" ${isRunning || fetchingRemotes ? 'disabled' : ''} type="button" title="Check GitHub for new commits (git fetch)" aria-label="Check GitHub for new commits">${ICONS.reload}</button>`
                    : ''
                }
              </div>
            </div>
            ${(() => {
              const grouped = groupBranchesForDropdown({
                branches: g.localBranches,
                activeBranch: g.branch,
                baseBranch: defaultBranchName,
                openPrBranches: g.openPrBranches || [],
              });
              const totalShown =
                grouped.activeDefault.length + grouped.openPr.length + grouped.localOnly.length;
              if (totalShown <= 1) {
                return `<input class="pg-input mono" style="width:100%;height:28px;font-size:11.5px;opacity:0.9;" type="text" readonly value="${escapeHtml(g.branch)}" aria-label="Active branch" />`;
              }
              const opt = (b: string) =>
                `<option value="${escapeHtml(b)}" ${b === g.branch ? 'selected' : ''}>${escapeHtml(b)}</option>`;
              return `<select id="pop-branch-select" class="pg-input mono" style="width:100%;height:28px;font-size:11.5px;" aria-label="Switch active branch">
                ${grouped.activeDefault.length > 0 ? `<optgroup label="Active / Default">${grouped.activeDefault.map(opt).join('')}</optgroup>` : ''}
                ${grouped.openPr.length > 0 ? `<optgroup label="Open PR">${grouped.openPr.map(opt).join('')}</optgroup>` : ''}
                ${grouped.localOnly.length > 0 ? `<optgroup label="Local Only">${grouped.localOnly.map(opt).join('')}</optgroup>` : ''}
              </select>`;
            })()}
            ${
              showNewBranchForm
                ? `<div class="pg-field-grid" style="padding:8px 10px;border:1px solid var(--pg-border);border-radius:8px;background:var(--pg-bg-muted,rgba(255,255,255,0.02));">
                     <div class="pg-subtitle" style="font-size:11px;">Starts from latest <code>${escapeHtml(defaultBranchName)}</code> so your main branch stays clean.</div>
                     <input id="pop-new-branch" class="pg-input mono" type="text" placeholder="e.g. feat/new-header" value="${escapeHtml(newBranchDraft)}" />
                     <div class="pg-actions-row">
                       <button id="pop-btn-create-branch" class="pg-btn primary" type="button">Create &amp; Switch</button>
                       <button id="btn-cancel-new-branch" class="pg-btn" type="button">Cancel</button>
                     </div>
                   </div>`
                : ''
            }
            ${
              g.remoteUrl
                ? `
              ${
                rebaseConflictFiles.length > 0 && allowMsg
                  ? `<div class="pg-diag-banner" role="alert">
                       <div style="font-size:11.5px;font-weight:600;color:var(--pg-danger);">Rebase conflict aborted safely</div>
                       <div class="pg-subtitle mono" style="font-size:10.5px;">${escapeHtml(rebaseConflictFiles.slice(0, 4).join(', '))}</div>
                       <button id="btn-gh-resolve-conflict" class="pg-btn primary" style="align-self:flex-start;" type="button">${ICONS.sparkles} Resolve Conflict in Chat</button>
                     </div>`
                  : ''
              }
              <div class="pg-actions-row nowrap">
                <button id="btn-toggle-new-branch" class="pg-btn" type="button" ${isRunning || rebasingLatest ? 'disabled' : ''}>${showNewBranchForm ? 'Close' : '+ New'}</button>
                <button id="btn-gh-rebase-latest" class="pg-btn ${totalBehind > 0 ? 'primary' : ''}" ${isRunning || rebasingLatest || fetchingRemotes ? 'disabled' : ''} type="button" aria-label="Pull & Rebase" title="Fetch and rebase onto latest remote commits (autostashes local edits)">
                  ${rebasingLatest ? 'Rebasing…' : totalBehind > 0 ? `↓ Pull (${totalBehind})` : '↓ Pull'}
                </button>
                ${
                  g.localBranches.length > 1 && ciStatusCache?.workspace === snapshot?.workspace && ciStatusCache?.releaseState?.canReview === true
                    ? `<button id="btn-gh-clean-merged" class="pg-btn" ${isRunning ? 'disabled' : ''} type="button" title="Safely delete only branches already merged into ${escapeHtml(defaultBranchName)} (exact SHA check)">Clean</button>`
                    : ''
                }
                ${
                  isNonGithubWebHost && g.remotePrUrl
                    ? `<button class="pg-btn" data-ext-url="${escapeHtml(g.remotePrUrl)}" type="button">${ICONS.branch} ${remoteHostType === 'gitlab' ? 'MR' : 'PR'} ↗</button>`
                    : ''
                }
                ${
                  mergeConflictHint && allowMsg
                    ? `<button id="btn-ask-merge-help" class="pg-btn primary" type="button">${ICONS.sparkles} Resolve</button>`
                    : ''
                }
              </div>
              ${
                leftoverBranches.length > 0
                  ? `<div class="pg-subcard" role="dialog" aria-label="Unmerged local branches" style="background:var(--pg-bg-elevated);padding:8px 10px;gap:6px;margin-top:2px;">
                       <div class="pg-card-head">
                         <strong style="font-size:11.5px;">Unmerged local-only branches (${leftoverBranches.length})</strong>
                         <button id="btn-dismiss-leftover" class="pg-pub-link-btn" type="button" style="font-size:10.5px;">Close</button>
                       </div>
                       <div class="pg-subtitle" style="font-size:10.5px;">Merged branches were removed automatically. Check only the branches you want to force-delete (<code>git branch -D</code>).</div>
                       ${leftoverBranches
                         .map((b) => {
                           const checked = selectedDiscardBranches.has(b.name);
                           const metaLine = [b.lastCommitDate, b.lastCommitSubject].filter(Boolean).join(' · ') || b.reason;
                           return `<label style="display:flex;align-items:flex-start;gap:7px;font-size:11px;padding:5px 7px;border-radius:6px;background:var(--pg-bg);border:1px solid var(--pg-border);cursor:pointer;">
                             <input type="checkbox" data-check-discard-branch="${escapeHtml(b.name)}" ${checked ? 'checked' : ''} style="margin-top:2px;" />
                             <span style="flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;">
                               <span class="mono" style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(b.name)}</span>
                               <span class="pg-subtitle" style="font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(metaLine)}">${escapeHtml(metaLine)}</span>
                             </span>
                           </label>`;
                         })
                         .join('')}
                       ${
                         confirmBatchDiscard && selectedDiscardBranches.size > 0
                           ? `<div class="pg-confirm-box">
                                <span>Permanently force-delete <strong>${selectedDiscardBranches.size}</strong> checked branch${selectedDiscardBranches.size === 1 ? '' : 'es'}?</span>
                                <div class="pg-actions-row nowrap">
                                  <button id="btn-confirm-batch-discard" class="pg-btn danger" type="button">Confirm Delete</button>
                                  <button id="btn-cancel-batch-discard" class="pg-btn" type="button">Cancel</button>
                                </div>
                              </div>`
                           : `<div class="pg-actions-row nowrap">
                                <button id="btn-req-batch-discard" class="pg-btn danger" ${selectedDiscardBranches.size === 0 ? 'disabled' : ''} type="button">Delete Selected (${selectedDiscardBranches.size})</button>
                                <button id="btn-cancel-leftover" class="pg-btn" type="button">Keep All</button>
                              </div>`
                       }
                     </div>`
                  : ''
              }
              ${
                snapshot.draftPrResult?.ok && snapshot.draftPrResult.metadata
                  ? (() => {
                      const md = snapshot.draftPrResult.metadata;
                      const lbls = Array.isArray(md.labels) && md.labels.length > 0 ? md.labels.join(', ') : 'None';
                      return `<div class="pg-pub-health-strip" style="flex-direction:column;align-items:flex-start;gap:4px;">
                        <div style="display:flex;align-items:center;justify-content:space-between;width:100%;gap:6px;">
                          <strong style="font-size:11px;">PR Metadata</strong>
                          ${
                            md.titleCheck
                              ? `<span class="pg-badge ${md.titleCheck.ok ? 'success' : 'warning'}" style="font-size:10px;" title="${escapeHtml(md.titleCheck.message)}">${md.titleCheck.ok ? 'Title OK' : 'Title format'}</span>`
                              : ''
                          }
                        </div>
                        <div class="pg-subtitle" style="font-size:10.5px;">Assignee: <span class="mono">${escapeHtml(md.assignee || 'None')}</span> · Milestone: <span>${escapeHtml(md.milestone || 'None')}</span></div>
                        <div class="pg-subtitle" style="font-size:10.5px;">Labels: <span class="mono">${escapeHtml(lbls)}</span></div>
                      </div>`;
                    })()
                  : ''
              }
              ${
                confirmPushMainSettings && onDefaultBranchGh
                  ? `<div class="pg-confirm-box" role="alertdialog" aria-label="Confirm direct push to protected branch">
                       <span><strong>⚠ Protected branch (<code>${escapeHtml(g.branch)}</code>)</strong> — pushing directly bypasses Pull Request review.</span>
                       <div class="pg-actions-row">
                         ${
                           !isNonGithubWebHost
                             ? `<button id="gh-switch-to-pr" class="pg-btn primary" type="button">${ICONS.branch} Create Branch &amp; PR Instead</button>`
                             : ''
                         }
                         <button id="gh-confirm-push-main" class="pg-btn danger" ${isRunning ? 'disabled' : ''} type="button">Push Directly to ${escapeHtml(g.branch)}</button>
                         <button id="gh-cancel-push-main" class="pg-btn" type="button">Cancel</button>
                       </div>
                     </div>`
                  : ''
              }
              ${showGitRun && run ? renderRunConsoleBlock(run) : ''}`
                : `<div class="pg-actions-row nowrap">
                     <button id="btn-toggle-new-branch" class="pg-btn" type="button">${showNewBranchForm ? 'Close' : '+ New'}</button>
                   </div>`
            }
          </div>

          ${
            isRepoAdmin
              ? `<div class="pg-subcard" data-advanced-settings="git">
            <div class="pg-card-head">
              <strong style="font-size:12.5px;">Advanced Settings</strong>
              <span class="pg-badge" style="font-size:9.5px;font-weight:500;">Admin</span>
            </div>
            ${
              g.remoteUrl
                ? `<div style="display:flex;flex-direction:column;gap:5px;">
                     <details class="pg-details" data-github-protection-rules="1">
                       <summary style="font-size:10.5px;">GitHub Protection${(() => {
                         const hyg = ghSecurityHygieneCache?.workspace === snapshot?.workspace ? ghSecurityHygieneCache : null;
                         return hyg?.summary ? ` · ${escapeHtml(hyg.summary)}` : '';
                       })()}</summary>
                       <div data-github-security-hygiene="1" style="display:flex;flex-direction:column;gap:8px;margin-top:6px;font-size:10px;color:var(--pg-text-secondary);">
                         ${(() => {
                           const hyg = ghSecurityHygieneCache?.workspace === snapshot?.workspace ? ghSecurityHygieneCache : null;
                           if (!hyg && !ghSecurityHygieneLoading && g.ghAuthenticated) {
                             queueMicrotask(() => {
                               void loadGhSecurityHygiene(false);
                             });
                           }
                           const hygChecks = Array.isArray(hyg?.checks) ? hyg!.checks! : [];
                           const hygFindings = Array.isArray(hyg?.findings) ? hyg!.findings! : [];
                           const hygReqChecks = Array.isArray(hyg?.requiredChecks) ? hyg!.requiredChecks! : [];
                           const hygRulesetNames = Array.isArray(hyg?.rulesetNames) ? hyg!.rulesetNames!.filter(Boolean) : [];
                           const hygDefaults = hyg?.defaults || {};
                           const defaultBranchLabel = String(hyg?.defaultBranch || g.defaultBranch || g.branch || 'main');
                           const rm = String(g.remoteUrl || '').match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
                           const hygUrl = hyg?.settingsUrl || (rm ? `https://github.com/${rm[1]}/${rm[2]}/settings/rules` : '');
                           const envsUrl = rm ? `https://github.com/${rm[1]}/${rm[2]}/settings/environments` : '';
                           const accessUrl = rm ? `https://github.com/${rm[1]}/${rm[2]}/settings/access` : '';

                           const findCheck = (re: RegExp) => hygChecks.find((c) => re.test(c.label));
                           const rulesetChk = findCheck(/Branch protection on/i);
                           const reqChk = findCheck(/Required status checks/i);
                           const codeownersChk = findCheck(/CODEOWNERS file/i);
                           const prodEnvChk = findCheck(/Production environment protection/i);

                           const canEdit = isRepoAdmin && g.ghAuthenticated && !hyg?.unavailable;
                           const stateBadge = (state: 'active' | 'recommended' | 'warning' | 'missing' | 'protected' | 'unknown') =>
                             state === 'active'
                               ? '<span class="pg-badge success" style="font-size:9px;padding:1px 5px;flex-shrink:0;">Active</span>'
                               : state === 'protected'
                                 ? '<span class="pg-badge success" style="font-size:9px;padding:1px 5px;flex-shrink:0;">Protected</span>'
                                 : state === 'recommended'
                                   ? '<span class="pg-badge warning" style="font-size:9px;padding:1px 5px;flex-shrink:0;">Recommended</span>'
                                   : state === 'warning'
                                     ? '<span class="pg-badge warning" style="font-size:9px;padding:1px 5px;flex-shrink:0;">Warning</span>'
                                     : state === 'missing'
                                       ? '<span class="pg-badge warning" style="font-size:9px;padding:1px 5px;flex-shrink:0;">Missing</span>'
                                       : '';
                           const badgeFor = (chk: { ok: boolean } | undefined, missingLabel = false) =>
                             chk ? stateBadge(chk.ok ? 'active' : missingLabel ? 'missing' : 'warning') : '';
                           const boolState = (val: boolean | null | undefined, warnWhenFalse = false): 'active' | 'recommended' | 'warning' | 'missing' | 'unknown' =>
                             typeof val === 'boolean' ? (val ? 'active' : warnWhenFalse ? 'warning' : 'recommended') : 'unknown';

                           const sectionHeading = (title: string, trailing = '') =>
                             `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:9.5px;font-weight:600;letter-spacing:0.02em;color:var(--pg-text-primary);padding-top:4px;border-top:1px solid var(--pg-border);">
                               <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${title}</span>
                               ${trailing}
                             </div>`;

                           const rulesetTitle =
                             hygRulesetNames.length > 0
                               ? `Branch Ruleset (${hygRulesetNames.join(', ')} → ${defaultBranchLabel})`
                               : `Branch Ruleset (${defaultBranchLabel})`;

                           const defaultToggleRow = (
                             key: string,
                             label: string,
                             liveVal: boolean | null | undefined,
                             warnWhenFalse = false,
                             missingReason = '',
                           ) => {
                             const isChecked = selectedGhProtectionRules.has(key);
                             const isDirty = ghProtectionDirty.has(key);
                             const isMissingLive = liveVal === false;
                             const badge = stateBadge(boolState(liveVal, warnWhenFalse));
                             const reasonHtml =
                               isMissingLive && missingReason
                                 ? `<div class="pg-subtitle" style="font-size:9px;line-height:1.3;padding-left:19px;">${escapeHtml(missingReason)}</div>`
                                 : '';
                             if (!canEdit) {
                               return `<div style="display:flex;flex-direction:column;gap:1px;">
                                 <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;">
                                   <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(label)}</span>
                                   ${badge}
                                 </div>
                                 ${reasonHtml}
                               </div>`;
                             }
                             return `<div style="display:flex;flex-direction:column;gap:1px;">
                               <label style="display:flex;align-items:center;justify-content:space-between;gap:8px;cursor:pointer;min-width:0;">
                                 <span style="display:inline-flex;align-items:center;gap:6px;min-width:0;">
                                   <input type="checkbox" data-gh-protect-rule="${key}" ${isChecked ? 'checked' : ''} style="margin:0;flex-shrink:0;" />
                                   <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(label)}${isDirty ? ' *' : ''}</span>
                                 </span>
                                 ${badge}
                               </label>
                               ${reasonHtml}
                             </div>`;
                           };

                           const reqChecksSection = reqChk
                             ? `<div data-gh-protect-section="required-checks" style="display:flex;flex-direction:column;gap:4px;">
                                  ${sectionHeading(
                                    `Required Status Checks (${selectedGhRequiredChecks.size}/${hygReqChecks.length})`,
                                    badgeFor(reqChk, true),
                                  )}
                                  ${
                                    hygReqChecks.length > 0
                                      ? `<div data-hygiene-required-pills="1" style="display:flex;flex-direction:column;gap:4px;">
                                           ${hygReqChecks
                                             .map((name) => {
                                               const checked = selectedGhRequiredChecks.has(name);
                                               const isDirty = ghRequiredChecksDirty.has(name);
                                               if (!canEdit) {
                                                 return `<span class="pg-subtitle" style="font-size:10px;">${escapeHtml(name)}</span>`;
                                               }
                                               return `<label style="display:flex;align-items:center;gap:6px;cursor:pointer;min-width:0;">
                                                 <input type="checkbox" data-gh-req-check="${escapeHtml(name)}" ${checked ? 'checked' : ''} style="margin:0;flex-shrink:0;" />
                                                 <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(name)}">${escapeHtml(name)}${isDirty ? ' *' : ''}</span>
                                               </label>`;
                                             })
                                             .join('')}
                                         </div>`
                                      : `<div class="pg-subtitle" style="font-size:10px;">No required checks configured on this ruleset.</div>`
                                  }
                                </div>`
                             : '';

                           const ghasFootnote =
                             hyg?.secretScanningStatus === 'unavailable'
                               ? `<div class="pg-subtitle" data-ghas-footnote="1" style="font-size:9.5px;opacity:0.8;">Secret scanning / push protection: <strong>N/A</strong> (not available on this plan${hyg.hasCiSecretScan ? ' · covered by CI secret scan' : ''}).</div>`
                               : hyg?.secretScanningStatus === 'active'
                                 ? `<div class="pg-subtitle" data-ghas-footnote="1" style="font-size:9.5px;opacity:0.8;">GitHub Secret Scanning + Push Protection active.</div>`
                                 : '';

                           const approvingNote =
                             hyg && !hyg.unavailable && rulesetChk?.ok && (hyg.requiredApprovingReviewCount === 0 || hyg.requiredApprovingReviewCount === null)
                               ? `<div class="pg-subtitle" data-approving-review-note="1" style="font-size:9.5px;line-height:1.35;">Required approving reviews is <code>0</code> — Recommended: set to <code>1+</code> before adding collaborators.</div>`
                               : '';

                           const dirtyCount = ghProtectionDirty.size + ghRequiredChecksDirty.size;
                           return `
                             <div class="pg-subtitle" style="font-size:10px;line-height:1.35;">
                               Keeps <code>${escapeHtml(defaultBranchLabel)}</code> safe — PRs must pass checks before merging, and changes are tracked in GitHub.
                             </div>
                             ${hyg?.unavailable ? `<div class="pg-subtitle" style="font-size:10px;">Read-only view — Admin/Maintain permission is required to modify GitHub settings.</div>` : ''}

                             <div data-gh-protect-section="ruleset" style="display:flex;flex-direction:column;gap:4px;">
                               ${sectionHeading(escapeHtml(rulesetTitle), badgeFor(rulesetChk, true))}
                               <div style="display:flex;flex-direction:column;gap:4px;">
                                 ${defaultToggleRow('strictChecks', 'Strict up-to-date branch checks', hygDefaults.strictChecks, false, 'Prevents stale PR branches from merging without rebasing.')}
                                 ${defaultToggleRow('linearHistory', 'Linear history', hygDefaults.linearHistory, false, 'Keeps commit history clean and easy to revert.')}
                                 ${defaultToggleRow('dismissStale', 'Dismiss stale reviews on push', hygDefaults.dismissStale, false, 'Re-requires approval after new commits are pushed.')}
                                 ${defaultToggleRow('threadResolution', 'Require review thread resolution', hygDefaults.threadResolution, false, 'Ensures all review comments are resolved before merge.')}
                                 ${defaultToggleRow('requireCodeOwnerReview', 'Require Code Owner review', hygDefaults.requireCodeOwnerReview, false, 'Requires owner approval on protected files.')}
                                 ${approvingNote}
                               </div>
                             </div>

                             ${reqChecksSection}

                             <div data-gh-protect-section="defaults" style="display:flex;flex-direction:column;gap:4px;">
                               ${sectionHeading('Repository Defaults')}
                               ${defaultToggleRow('squashOnly', 'Squash-only merges', hygDefaults.squashOnly, false, 'Keeps one clean commit per PR on the default branch.')}
                               ${defaultToggleRow('disableAutoMerge', 'Auto-merge off', hygDefaults.autoMergeDisabled, false, 'Requires intentional manual merges by a maintainer.')}
                               ${defaultToggleRow('autoDeleteBranches', 'Auto-delete merged branches', hygDefaults.deleteBranchOnMerge, false, 'Automatically cleans up stale merged branches.')}
                               ${defaultToggleRow('readOnlyActionsToken', 'Read-only Actions token', hygDefaults.readOnlyActionsToken, true, 'Limits default workflow token permissions (least privilege).')}
                               ${defaultToggleRow('blockPrApprovals', 'Block Actions from approving PRs', hygDefaults.blockPrApprovals, true, 'Stops automated workflows from approving their own PRs.')}
                               ${
                                 hyg?.secretScanningStatus === 'active' || hyg?.secretScanningStatus === 'disabled'
                                   ? defaultToggleRow(
                                       'secretScanning',
                                       'Secret scanning + push protection',
                                       hyg.secretScanningStatus === 'active',
                                       true,
                                       'Blocks accidental commits containing live tokens or keys.',
                                     )
                                   : ''
                               }
                             </div>

                             <div data-gh-protect-section="environments-access" style="display:flex;flex-direction:column;gap:4px;">
                               ${sectionHeading('Deployment Environments & Access')}
                               ${
                                 prodEnvChk
                                   ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;">
                                        <span>Production environment protection</span>
                                        <span style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0;">
                                          ${stateBadge(prodEnvChk.ok ? 'protected' : 'missing')}
                                          ${!prodEnvChk.ok && envsUrl ? `<button class="pg-pub-link-btn" data-ext-url="${escapeHtml(envsUrl)}" type="button" style="font-size:9.5px;">Open in GitHub ↗</button>` : ''}
                                        </span>
                                      </div>`
                                   : ''
                               }
                               <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;">
                                 <span><code>CODEOWNERS</code></span>
                                 ${badgeFor(codeownersChk, true)}
                               </div>
                               <div data-github-roles="1" style="display:flex;flex-direction:column;gap:4px;min-width:0;">
                                 <span class="pg-subtitle" style="font-size:9.5px;line-height:1.35;"><strong>Roles &amp; Access:</strong> Builders = <code>Write</code>; Reviewers/Owners = <code>Maintain</code>/<code>Admin</code> in <code>CODEOWNERS</code>.</span>
                                 <div class="pg-actions-row" style="gap:10px;flex-wrap:wrap;">
                                   ${allowMsg ? `<button id="btn-edit-codeowners-pr" class="pg-pub-link-btn" type="button" style="font-size:9.5px;">Edit CODEOWNERS (PR)</button>` : ''}
                                   ${accessUrl ? `<button class="pg-pub-link-btn" type="button" data-ext-url="${escapeHtml(accessUrl)}" style="font-size:9.5px;">Manage Collaborators ↗</button>` : ''}
                                 </div>
                               </div>
                             </div>

                             ${ghasFootnote}

                             <div class="pg-actions-row" style="flex-wrap:wrap;gap:8px;padding-top:6px;border-top:1px solid var(--pg-border);align-items:center;">
                               ${
                                 canEdit
                                   ? `<button id="btn-setup-repo-governance" class="pg-btn ${dirtyCount > 0 ? 'primary' : ''}" type="button" ${isRunning || dirtyCount === 0 ? 'disabled' : ''} style="height:24px;padding:0 10px;font-size:10.5px;">${dirtyCount > 0 ? `Apply ${dirtyCount} change${dirtyCount === 1 ? '' : 's'}` : 'No changes'}</button>`
                                   : ''
                               }
                               <button id="btn-refresh-gh-hygiene" class="pg-pub-link-btn" type="button" ${ghSecurityHygieneLoading ? 'disabled' : ''}>${ghSecurityHygieneLoading ? 'Checking…' : 'Refresh'}</button>
                               ${hygUrl ? `<button class="pg-pub-link-btn" data-ext-url="${escapeHtml(hygUrl)}" type="button">Settings ↗</button>` : ''}
                               ${
                                 hygFindings.length > 0 && allowMsg
                                   ? `<button id="btn-fix-gh-hygiene" class="pg-btn" type="button" style="height:22px;padding:0 8px;font-size:10px;margin-left:auto;">${ICONS.sparkles} Fix in chat</button>`
                                   : ''
                               }
                             </div>`;
                         })()}
                       </div>
                     </details>
                   </div>`
                : ''
            }
            <details class="pg-details" data-github-pr-settings="1">
              <summary style="font-size:10.5px;">Pull Request</summary>
              <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--pg-text-secondary);cursor:pointer;">
                  <input id="set-use-pr-template" type="checkbox" ${s.github?.prTemplate ? 'checked' : ''} style="margin:0;" />
                  <span>Fill PR description from template automatically</span>
                </label>
                <label style="display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--pg-text-secondary);cursor:pointer;">
                  <input id="set-conv-title" type="checkbox" ${s.github?.requireConventionalTitle ? 'checked' : ''} style="margin:0;" />
                  <span>Require Conventional Commit PR titles (<code>feat: ...</code>)</span>
                </label>
                ${
                  Object.keys(s.github?.pushEnv || {}).length > 0
                    ? `<details class="pg-details" data-github-prepush-override="1" style="margin-top:2px;">
                         <summary style="font-size:10px;color:var(--pg-text-muted);">Pre-push hook override (saved)</summary>
                         <div style="display:flex;flex-direction:column;gap:4px;margin-top:4px;font-size:10px;color:var(--pg-text-secondary);">
                           <div>This repo's local pre-push hook requires an opt-in flag when pushing.</div>
                           <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                             <code style="font-size:9.5px;opacity:0.85;">${escapeHtml(Object.entries(s.github?.pushEnv || {}).map(([k, v]) => `${k}=${v}`).join(' '))}</code>
                             <button id="btn-clear-push-env" class="pg-pub-link-btn" type="button" title="Remove saved pre-push override for this workspace">Remove</button>
                           </div>
                         </div>
                       </details>`
                    : ''
                }
              </div>
            </details>
            ${
              ciStatusCache?.workspace === snapshot?.workspace && ciStatusCache?.releaseState?.canAdminRepo === true
                ? (() => {
                    const ghReadinessCi = ghHostingReadinessCache?.workspace === snapshot?.workspace ? ghHostingReadinessCache : null;
                    const wfMetaCi = s.workflows as { ci?: { file?: string } } | undefined;
                    const ciWfItems =
                      Array.isArray(ghReadinessCi?.ciWorkflows) && ghReadinessCi!.ciWorkflows!.length > 0
                        ? ghReadinessCi!.ciWorkflows!
                        : wfMetaCi?.ci?.file
                          ? [{ file: wfMetaCi.ci.file, displayName: wfMetaCi.ci.file }]
                          : [];
                    const ciSummary = [
                      ciWfItems.length > 0 ? `${ciWfItems.length} workflow${ciWfItems.length === 1 ? '' : 's'}` : '',
                      `${selectedCiChecks.size} checks selected`,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return `<div>
              <details class="pg-details" data-github-ci-workflows="1">
                <summary style="font-size:11px;">CI — ${escapeHtml(ciSummary)}</summary>
                <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
                  <div class="pg-card-head">
                    <span class="pg-subtitle" style="font-size:10px;line-height:1.35;">${ciWfItems.length > 0 ? `Active: ${ciWfItems.map((w) => `<code>${escapeHtml(w.file)}</code>`).join(' · ')}` : 'No pure CI workflow detected yet.'}</span>
                    <button id="btn-reset-ci-checks" class="pg-btn" type="button" style="height:22px;padding:0 8px;font-size:10px;flex-shrink:0;" title="Reset selection to recommended checks detected in this project">Reset</button>
                  </div>`;
                  })() +
                  `
            ${(() => {
              const rec = recommendDefaultCiChecks(snapshot?.ciStack?.commands);
              if (snapshot?.workspace && selectedCiChecksWorkspace !== snapshot.workspace) {
                selectedCiChecksWorkspace = snapshot.workspace;
                selectedCiChecks = new Set(rec.recommended);
              }
              const byId = new Map(CI_CHECK_CATALOG.map((c) => [c.id, c]));
              const cmdKeyById: Record<string, string> = {
                lint: 'lint',
                format: 'format',
                typecheck: 'types',
                test: 'test',
                coverage: 'coverage',
                build: 'build',
                bundle: 'bundle',
                dead_code: 'deadCode',
                sast: 'sast',
                i18n: 'i18n',
                db: 'db',
                smoke: 'e2e',
                audit: 'audit',
              };
              const cmdsMap = snapshot?.ciStack?.commands || {};
              const renderChip = (id: string, muted = false) => {
                const chk = byId.get(id);
                if (!chk) return '';
                const isChecked = selectedCiChecks.has(chk.id);
                const isInfoOpen = activeCiCheckInfoId === chk.id;
                const shortCost = String(chk.cost || '').split('·')[1]?.trim() || chk.cost;
                return `<div style="display:flex;align-items:center;gap:6px;font-size:11px;padding:4px 6px;border-radius:6px;background:${isInfoOpen ? 'var(--pg-bg-elevated)' : 'transparent'};border:1px solid ${isInfoOpen ? 'var(--pg-accent, #3b82f6)' : 'transparent'};opacity:${muted ? '0.68' : '1'};min-width:0;">
                  <label style="display:flex;align-items:center;gap:6px;flex:1;min-width:0;cursor:pointer;">
                    <input type="checkbox" data-ci-check-id="${chk.id}" ${isChecked ? 'checked' : ''} style="margin:0;flex:0 0 auto;" />
                    <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--pg-text);">${escapeHtml(chk.label)}</span>
                  </label>
                  <span style="font-size:9.5px;color:var(--pg-text-muted);flex:0 0 auto;">${escapeHtml(shortCost)}</span>
                  <button type="button" data-ci-check-info="${chk.id}" aria-label="Explain ${escapeHtml(chk.label)}" title="Explain ${escapeHtml(chk.label)}" style="flex:0 0 auto;width:15px;height:15px;border-radius:999px;border:1px solid var(--pg-border);background:${isInfoOpen ? 'var(--pg-accent, #3b82f6)' : 'transparent'};color:${isInfoOpen ? '#fff' : 'var(--pg-text-muted)'};font-size:9.5px;line-height:1;padding:0;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;">?</button>
                </div>`;
              };
              const infoChk = activeCiCheckInfoId ? byId.get(activeCiCheckInfoId) : null;
              const infoCmd = infoChk ? String(cmdsMap[cmdKeyById[infoChk.id] || ''] || '').trim() : '';
              const infoHtml = infoChk
                ? `<div role="region" aria-label="${escapeHtml(infoChk.label)} details" style="padding:8px 10px;border-radius:8px;background:var(--pg-bg-elevated);border:1px solid var(--pg-accent, #3b82f6);font-size:11px;display:flex;flex-direction:column;gap:4px;">
                     <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                       <strong style="font-size:11.5px;">${escapeHtml(infoChk.label)}</strong>
                       <span style="display:inline-flex;align-items:center;gap:6px;">
                         <span class="pg-badge" style="font-size:9.5px;padding:1px 6px;">${escapeHtml(infoChk.cost)}</span>
                         <button type="button" id="btn-close-ci-info" class="pg-pub-link-btn" style="font-size:12px;line-height:1;" aria-label="Close explanation">×</button>
                       </span>
                     </div>
                     <div class="pg-subtitle" style="font-size:10.5px;">${escapeHtml(infoChk.description)}</div>
                     <div style="font-size:10px;color:var(--pg-text-muted);">
                       ${
                         infoCmd
                           ? `Command: <code class="mono" style="font-size:10px;">${escapeHtml(infoCmd)}</code>`
                           : infoChk.id === 'i18n'
                             ? 'No script detected — uses built-in locale JSON key parity check.'
                             : 'No script detected in this repo — skips cleanly with a notice.'
                       }
                     </div>
                   </div>`
                : '';
              return `<div class="pg-field-label" style="gap:6px;">
                <div style="display:flex;flex-direction:column;gap:1px;">
                  ${rec.recommended.map((id) => renderChip(id)).join('')}
                </div>
                ${
                  rec.optionalHeavy.length > 0
                    ? `<details style="margin-top:2px;">
                         <summary style="font-size:10.5px;color:var(--pg-text-secondary);cursor:pointer;">Optional / heavy (${rec.optionalHeavy.length})</summary>
                         <div style="display:flex;flex-direction:column;gap:1px;margin-top:4px;">
                           ${rec.optionalHeavy.map((id) => renderChip(id)).join('')}
                         </div>
                       </details>`
                    : ''
                }
                ${
                  rec.missing.length > 0
                    ? `<details style="margin-top:2px;">
                         <summary style="font-size:10px;color:var(--pg-text-muted);cursor:pointer;">Not detected in this repo (${rec.missing.length})</summary>
                         <div style="display:flex;flex-direction:column;gap:1px;margin-top:4px;">
                           ${rec.missing.map((id) => renderChip(id, true)).join('')}
                         </div>
                       </details>`
                    : ''
                }
                ${infoHtml}
                <button id="btn-apply-ci-checks" class="pg-btn primary" type="button" ${isRunning || selectedCiChecks.size === 0 ? 'disabled' : ''} style="height:28px;font-size:11px;margin-top:4px;justify-content:center;" title="Write .github/workflows/pr-validation.yml with only your selected checks">Apply Selected Checks (${selectedCiChecks.size})</button>
              </div>`;
            })()}
                </div>
              </details>
          </div>`
                : ''
            }
            ${
              g.remoteUrl
                ? (() => {
                    const rm = String(g.remoteUrl || '').match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
                    if (!rm) return '';
                    const baseGh = `https://github.com/${rm[1]}/${rm[2]}`;
                    const ghReadiness = ghHostingReadinessCache?.workspace === snapshot?.workspace ? ghHostingReadinessCache : null;
                    if (!ghReadiness && !ghHostingReadinessLoading && g.ghAuthenticated) {
                      void loadGhHostingReadiness(false);
                    }
                    const ghMissingEnvs = Array.isArray(ghReadiness?.missingEnvs) ? ghReadiness!.missingEnvs! : [];
                    const ghMissingVars = Array.isArray(ghReadiness?.missingVars) ? ghReadiness!.missingVars! : [];
                    const ghMissingSecrets = Array.isArray(ghReadiness?.missingSecrets) ? ghReadiness!.missingSecrets! : [];
                    const ghConfiguredVars = Array.isArray(ghReadiness?.configuredVars) ? ghReadiness!.configuredVars! : [];
                    const ghConfiguredVarEntries =
                      Array.isArray(ghReadiness?.configuredVarEntries) && ghReadiness!.configuredVarEntries!.length > 0
                        ? ghReadiness!.configuredVarEntries!
                        : ghConfiguredVars.map((name) => ({ name, value: '' }));
                    const ghConfiguredSecrets = Array.isArray(ghReadiness?.configuredSecrets) ? ghReadiness!.configuredSecrets! : [];
                    const ghOptionalSecrets = Array.isArray(ghReadiness?.optionalSecrets) ? ghReadiness!.optionalSecrets! : [];
                    const hasMissing = ghMissingEnvs.length > 0 || ghMissingVars.length > 0 || ghMissingSecrets.length > 0;
                    const statusSummary = hasMissing
                      ? `${ghMissingEnvs.length + ghMissingVars.length + ghMissingSecrets.length} missing`
                      : ghReadiness?.usesOidc
                        ? 'Keyless OIDC / WIF ✓'
                        : 'All required set ✓';
                    const varsSummaryParts = [
                      `${ghConfiguredVars.length} var${ghConfiguredVars.length === 1 ? '' : 's'}`,
                      `${ghConfiguredSecrets.length} secret${ghConfiguredSecrets.length === 1 ? '' : 's'}`,
                      ghOptionalSecrets.length > 0 ? `${ghOptionalSecrets.length} optional` : '',
                    ].filter(Boolean);
                    return `<details class="pg-details" data-github-actions-links="1">
                      <summary style="font-size:10.5px;">Actions &amp; Environments — ${escapeHtml(statusSummary)}</summary>
                      <div data-github-vars-secrets="1" style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
                        <div class="pg-actions-row" style="flex-wrap:wrap;gap:6px;">
                          <button class="pg-pub-link-btn" data-ext-url="${escapeHtml(`${baseGh}/deployments`)}" type="button">Deployments ↗</button>
                          <button class="pg-pub-link-btn" data-ext-url="${escapeHtml(`${baseGh}/settings/environments`)}" type="button">Environments ↗</button>
                          <button class="pg-pub-link-btn" data-ext-url="${escapeHtml(`${baseGh}/settings/variables/actions`)}" type="button">Variables ↗</button>
                          <button class="pg-pub-link-btn" data-ext-url="${escapeHtml(`${baseGh}/settings/secrets/actions`)}" type="button">Secrets ↗</button>
                        </div>
                        ${
                          hasMissing
                            ? `<div style="display:flex;flex-direction:column;gap:3px;font-size:10px;color:var(--pg-warning);">
                                 ${ghMissingVars.length > 0 ? `<div><strong>Missing vars:</strong> ${ghMissingVars.map((n) => `<code>${escapeHtml(n)}</code>`).join(' ')}</div>` : ''}
                                 ${ghMissingSecrets.length > 0 ? `<div><strong>Missing secrets:</strong> ${ghMissingSecrets.map((n) => `<code>${escapeHtml(n)}</code>`).join(' ')}</div>` : ''}
                               </div>`
                            : `<div style="font-size:10px;color:var(--pg-success);">${ghReadiness?.usesOidc ? 'Keyless OIDC / WIF active — no cloud secrets required.' : 'All required variables and secrets are configured.'}</div>`
                        }
                        <div class="pg-subtitle" style="font-size:9.5px;">${escapeHtml(varsSummaryParts.join(', '))}</div>
                        ${
                          ghConfiguredVarEntries.length > 0
                            ? `<div data-github-var-values="1" style="display:grid;grid-template-columns:1fr;gap:3px;padding:6px 8px;border-radius:6px;background:var(--pg-bg-elevated);border:1px solid var(--pg-border);font-size:10px;">
                                 ${ghConfiguredVarEntries
                                   .map(
                                     (e) => `<div style="display:flex;justify-content:space-between;gap:8px;min-width:0;">
                                       <code style="font-size:9.5px;color:var(--pg-text-secondary);flex-shrink:0;">${escapeHtml(e.name)}</code>
                                       <code style="font-size:9.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;" title="${escapeHtml(e.value)}">${escapeHtml(e.value || '—')}</code>
                                     </div>`,
                                   )
                                   .join('')}
                               </div>`
                            : ''
                        }
                        ${
                          ghConfiguredSecrets.length > 0
                            ? `<div style="font-size:10px;color:var(--pg-text-secondary);"><strong>Secrets (names only):</strong> ${ghConfiguredSecrets.map((n) => `<code>${escapeHtml(n)}</code>`).join(' ')}</div>`
                            : ''
                        }
                        ${
                          ghOptionalSecrets.length > 0
                            ? `<div style="font-size:10px;color:var(--pg-text-muted);"><strong>Optional (unset):</strong> ${ghOptionalSecrets.map((n) => `<code>${escapeHtml(n)}</code>`).join(' ')}</div>`
                            : ''
                        }
                        ${
                          ghMissingEnvs.length > 0
                            ? `<button id="btn-ensure-gh-envs" class="pg-btn primary" type="button" style="height:26px;font-size:11px;align-self:flex-start;" ${ghEnsureEnvsBusy ? 'disabled' : ''}>${ghEnsureEnvsBusy ? 'Creating…' : `Create Missing Environments (${ghMissingEnvs.length})`}</button>`
                            : ''
                        }
                      </div>
                    </details>`;
                  })()
                : ''
            }
          </div>`
              : ''
          }
      `
          : ''
      }
    `;

    restoreOpenDetailsSummaries(body, openGhDetailsBeforeRender);
    bindGitInitBlock('ghscope');
    if (showGitRun && run) bindRunConsoleListeners(body);

    body.querySelectorAll<HTMLDetailsElement>('details[data-gh-details]').forEach((det) => {
      det.addEventListener('toggle', () => {
        const key = det.dataset.ghDetails || '';
        if (!key) return;
        if (det.open) openGithubDetails.add(key);
        else openGithubDetails.delete(key);
      });
    });

    body.querySelectorAll('[data-ext-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const u = (btn as HTMLElement).dataset.extUrl || '';
        if (u) void openUrlOrPane(u);
      });
    });

    body.querySelector('#btn-ensure-gh-envs')?.addEventListener('click', async () => {
      const ghMissing =
        ghHostingReadinessCache?.workspace === snapshot?.workspace && Array.isArray(ghHostingReadinessCache?.missingEnvs)
          ? ghHostingReadinessCache!.missingEnvs!
          : [];
      if (ghEnsureEnvsBusy || ghMissing.length === 0) return;
      ghEnsureEnvsBusy = true;
      renderSettingsDrawer();
      try {
        const res = await callAppTool('app_ensure_gh_environments', { environments: ghMissing });
        const data = res.structuredContent as { ok?: boolean; created?: string[]; error?: string; errors?: string[] } | undefined;
        if (data?.ok) {
          showToast(`Created GitHub Environment(s): ${(data.created || ghMissing).join(', ')}.`);
        } else {
          showToast(data?.error || (data?.errors || []).join('; ') || 'Could not create GitHub Environments.');
        }
      } finally {
        ghEnsureEnvsBusy = false;
        void loadGhHostingReadiness(true);
      }
    });

    body.querySelector('#btn-refresh-gh-hygiene')?.addEventListener('click', () => {
      void loadGhSecurityHygiene(true);
    });
    body.querySelector('#btn-fix-gh-hygiene')?.addEventListener('click', () => {
      const hyg = ghSecurityHygieneCache?.workspace === snapshot?.workspace ? ghSecurityHygieneCache : null;
      const findings = Array.isArray(hyg?.findings) ? hyg!.findings! : [];
      if (findings.length === 0) return;
      const lines = findings.map((f) => `- **${f.severity === 'warning' ? 'Warning' : 'Info'} — ${f.label}:** ${f.detail}`);
      void sendPromptToAgent(
        [
          `Review and help me fix these read-only GitHub Security & Rulesets Hygiene findings for **${hyg?.repoSlug || s.projectName}** (default branch \`${hyg?.defaultBranch || g.defaultBranch || 'main'}\`):`,
          '',
          ...lines,
          '',
          '- Do NOT modify GitHub settings automatically — explain each change and show exact commands or Draft PR diffs for my approval first.',
          hyg?.settingsUrl ? `- GitHub Rulesets link: ${hyg.settingsUrl}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        'Sent GitHub Security & Rulesets Hygiene findings to chat…',
      );
    });

    const brSel = document.getElementById('pop-branch-select') as HTMLSelectElement | null;
    brSel?.addEventListener('change', async () => {
      const res = await callAppTool('app_manage_branch', { action: 'switch', branchName: brSel.value });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      const br = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)?.branchResult;
      showToast(br?.ok ? br.message || 'Switched branch.' : br?.error || 'Could not switch branch.');
    });

    document.getElementById('btn-toggle-new-branch')?.addEventListener('click', () => {
      showNewBranchForm = !showNewBranchForm;
      renderSettingsDrawer();
    });
    document.getElementById('btn-cancel-new-branch')?.addEventListener('click', () => {
      showNewBranchForm = false;
      newBranchDraft = '';
      renderSettingsDrawer();
    });
    const nbInp = document.getElementById('pop-new-branch') as HTMLInputElement | null;
    nbInp?.addEventListener('input', () => {
      newBranchDraft = nbInp.value;
    });
    document.getElementById('pop-btn-create-branch')?.addEventListener('click', async () => {
      const target = (nbInp?.value || newBranchDraft || '').trim();
      if (!target) {
        showToast('Type a branch name first.');
        return;
      }
      const res = await callAppTool('app_manage_branch', { action: 'create', branchName: target });
      if (res.structuredContent) {
        newBranchDraft = '';
        showNewBranchForm = false;
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
      const br = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)?.branchResult;
      showToast(br?.ok ? br.message || 'Created branch.' : br?.error || 'Failed to create branch.');
    });

    document.getElementById('btn-gh-fetch-remotes')?.addEventListener('click', async () => {
      if (fetchingRemotes) return;
      fetchingRemotes = true;
      renderSettingsDrawer();
      try {
        const res = await callAppTool('app_github_collab', { action: 'fetch_remotes' });
        const snap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
        if (snap) applySnapshot(snap);
        const synced = await maybeAutoSyncMergedBranch();
        if (!synced) {
          const cr = snap?.collabResult as { ok?: boolean; message?: string; error?: string } | undefined;
          showToast(cr?.ok ? cr.message || 'Checked GitHub for updates.' : cr?.error || 'Fetch failed.');
        }
      } finally {
        fetchingRemotes = false;
        renderSettingsDrawer();
      }
    });
    document.getElementById('btn-gh-rebase-latest')?.addEventListener('click', async () => {
      if (rebasingLatest) return;
      rebasingLatest = true;
      renderSettingsDrawer();
      try {
        const res = await callAppTool('app_github_collab', { action: 'rebase_latest' });
        const snap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
        const cr = snap?.collabResult as
          | { ok?: boolean; message?: string; error?: string; conflict?: boolean; conflictingFiles?: string[] }
          | undefined;
        rebaseConflictFiles = cr?.conflict && Array.isArray(cr.conflictingFiles) ? cr.conflictingFiles : [];
        if (snap) applySnapshot(snap);
        if (cr?.ok && !isNonGithubWebHost && (snap?.git.localBranches.length || 0) > 1) {
          const cleanRes = await callAppTool('app_clean_merged_branches', {});
          const cleanData = cleanRes.structuredContent as
            | (PipeGravitySnapshot & { cleanupResult?: { deletedBranches: string[] } })
            | undefined;
          if (cleanData) applySnapshot(cleanData);
          const deleted = cleanData?.cleanupResult?.deletedBranches || [];
          showToast(
            deleted.length > 0
              ? `Synced & auto-removed ${deleted.length} merged branch${deleted.length === 1 ? '' : 'es'}: ${deleted.join(', ')}.`
              : cr.message || 'Rebased onto latest!',
          );
        } else {
          showToast(cr?.ok ? cr.message || 'Rebased onto latest!' : cr?.error || 'Rebase failed.');
        }
      } finally {
        rebasingLatest = false;
        renderSettingsDrawer();
      }
    });
    document.getElementById('btn-gh-resolve-conflict')?.addEventListener('click', () => {
      const files = rebaseConflictFiles.join(', ');
      rebaseConflictFiles = [];
      openDrawer(null);
      void sendPromptToAgent(
        `Rebasing \`${snapshot?.workspace || ''}\` onto the latest remote branch hit overlapping edits in: ${files}. Please inspect these files, merge both sets of changes cleanly without losing work, and verify tests pass.`,
        'Sent merge conflict files to chat.',
      );
    });

    document.getElementById('btn-git-sync')?.addEventListener('click', () => {
      if (onDefaultBranchGh) {
        confirmPushMainSettings = true;
        renderSettingsDrawer();
        return;
      }
      void triggerStep('git_sync', false, '');
    });

    document.getElementById('gh-pr-options-details')?.addEventListener('toggle', async (ev) => {
      const det = ev.currentTarget as HTMLDetailsElement | null;
      const wsKey = snapshot?.workspace || '';
      if (!det?.open || !wsKey || prMilestonesLoadedFor === wsKey) return;
      prMilestonesLoadedFor = wsKey;
      const res = await callAppTool('app_list_pr_metadata', {});
      const meta = res.structuredContent as
        | { openMilestones?: Array<{ number: number; title: string }>; defaultAssignee?: string }
        | undefined;
      if (meta) {
        prMilestonesList = Array.isArray(meta.openMilestones) ? meta.openMilestones : [];
        prMetadataDefaultAssignee = String(meta.defaultAssignee || '');
        const sel = document.getElementById('pr-milestone-select') as HTMLSelectElement | null;
        if (sel) {
          sel.innerHTML = `<option value="">None</option>${prMilestonesList
            .map(
              (m) =>
                `<option value="${escapeHtml(m.title)}" ${m.title === prMilestoneDraft ? 'selected' : ''}>${escapeHtml(m.title)}</option>`,
            )
            .join('')}`;
        }
        const assigneeIn = document.getElementById('pr-assignee-input') as HTMLInputElement | null;
        if (assigneeIn && prMetadataDefaultAssignee) {
          assigneeIn.placeholder = prMetadataDefaultAssignee;
        }
      }
    });
    document.getElementById('pr-assignee-input')?.addEventListener('input', (ev) => {
      prAssigneeDraft = (ev.currentTarget as HTMLInputElement).value.trim();
    });
    document.getElementById('pr-milestone-select')?.addEventListener('change', (ev) => {
      prMilestoneDraft = (ev.currentTarget as HTMLSelectElement).value.trim();
    });

    document.getElementById('gh-switch-to-pr')?.addEventListener('click', async () => {
      confirmPushMainSettings = false;
      renderSettingsDrawer();
      const res = await callAppTool('app_create_pr', {
        draft: true,
        targetRepo: g.isFork ? 'upstream' : 'origin',
        ...(prAssigneeDraft ? { assignee: prAssigneeDraft } : {}),
        ...(prMilestoneDraft ? { milestone: prMilestoneDraft } : {}),
      });
      const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
      const prRes = nextSnap?.draftPrResult;
      if (nextSnap) applySnapshot(nextSnap);
      if (prRes?.ok && prRes.prUrl) {
        showToast(prRes.existing ? `Updated existing PR: ${prRes.prUrl}` : `Draft PR opened: ${prRes.prUrl}`);
        void openUrlOrPane(prRes.prUrl);
      } else {
        showToast(prRes?.error || 'Could not create Pull Request.');
      }
    });
    document.getElementById('gh-confirm-push-main')?.addEventListener('click', () => {
      confirmPushMainSettings = false;
      renderSettingsDrawer();
      void triggerStep('git_sync', false, '');
    });
    document.getElementById('gh-cancel-push-main')?.addEventListener('click', () => {
      confirmPushMainSettings = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-jump-publish-pr')?.addEventListener('click', async () => {
      showToast('Opening Draft PR on GitHub…');
      const res = await callAppTool('app_create_pr', {
        draft: true,
        targetRepo: g.isFork ? 'upstream' : 'origin',
        ...(prAssigneeDraft ? { assignee: prAssigneeDraft } : {}),
        ...(prMilestoneDraft ? { milestone: prMilestoneDraft } : {}),
      });
      const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
      const prRes = nextSnap?.draftPrResult;
      if (nextSnap) applySnapshot(nextSnap);
      if (prRes?.ok && prRes.prUrl) {
        showToast(prRes.existing ? `Updated existing PR: ${prRes.prUrl}` : `Draft PR opened: ${prRes.prUrl}`);
        void openUrlOrPane(prRes.prUrl);
      } else {
        showToast(prRes?.error || 'Could not create Pull Request.');
      }
    });
    document.getElementById('set-use-pr-template')?.addEventListener('change', async (ev) => {
      const checked = Boolean((ev.currentTarget as HTMLInputElement).checked);
      const prTemplate = checked ? '.github/pull_request_template.md' : '';
      const res = await callAppTool('app_save_settings', { github: { prTemplate } });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      showToast(checked ? 'PR template enabled.' : 'PR template disabled.');
    });
    document.getElementById('set-conv-title')?.addEventListener('change', async (ev) => {
      const requireConventionalTitle = Boolean((ev.currentTarget as HTMLInputElement).checked);
      const res = await callAppTool('app_save_settings', { github: { requireConventionalTitle } });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      showToast(
        requireConventionalTitle
          ? 'Conventional Commit PR titles required.'
          : 'Conventional Commit PR title check optional.',
      );
    });
    document.getElementById('btn-clear-push-env')?.addEventListener('click', async () => {
      const res = await callAppTool('app_save_settings', { github: { pushEnv: {} } });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      renderSettingsDrawer();
      showToast('Removed saved push flag for this workspace.');
    });
    body.querySelectorAll<HTMLInputElement>('[data-ci-check-id]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const id = chk.dataset.ciCheckId || '';
        if (!id) return;
        if (chk.checked) selectedCiChecks.add(id);
        else selectedCiChecks.delete(id);
        renderSettingsDrawer();
      });
    });

    body.querySelectorAll<HTMLButtonElement>('[data-ci-check-info]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const id = btn.dataset.ciCheckInfo || '';
        activeCiCheckInfoId = activeCiCheckInfoId === id ? '' : id;
        renderSettingsDrawer();
      });
    });

    document.getElementById('btn-close-ci-info')?.addEventListener('click', () => {
      activeCiCheckInfoId = '';
      renderSettingsDrawer();
    });

    document.getElementById('btn-reset-ci-checks')?.addEventListener('click', () => {
      const rec = recommendDefaultCiChecks(snapshot?.ciStack?.commands);
      selectedCiChecks = new Set(rec.recommended);
      selectedCiChecksWorkspace = snapshot?.workspace || '';
      renderSettingsDrawer();
    });

    document.getElementById('btn-apply-ci-checks')?.addEventListener('click', async () => {
      const checks = Array.from(selectedCiChecks);
      if (checks.length === 0) {
        showToast('Select at least one CI check first.');
        return;
      }
      const res = await callAppTool('app_apply_ci_strategy', {
        strategy: 'basic',
        selectedChecks: checks,
      });
      const out = res.structuredContent as { ok?: boolean; message?: string } | undefined;
      showToast(out?.message || (res.isError ? 'Could not write CI workflow.' : 'CI workflow updated.'));
    });

    document.getElementById('btn-refresh-repo-perms')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-refresh-repo-perms') as HTMLButtonElement | null;
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Checking…';
      }
      try {
        const ciRes = await callAppTool('app_get_ci_status', {});
        const ciData = ciRes.structuredContent as
          | Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'>
          | undefined;
        if (ciData && snapshot) {
          setCiStatusCache(snapshot.workspace, ciData);
          showToast(
            typeof ciData.releaseState?.canAdminRepo === 'boolean'
              ? `Permissions updated (${ciData.releaseState.roleLabel || 'Builder'}).`
              : 'Reload PipeGravity to pick up the updated server.',
          );
          renderSettingsDrawer();
          if (publishPopoverOpen) renderPublishPopover();
        }
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Refresh';
        }
      }
    });

    document.getElementById('btn-edit-codeowners-pr')?.addEventListener('click', () => {
      const base = s.baseBranch || g.defaultBranch || 'main';
      void sendPromptToAgent(
        [
          `Inspect \`.github/CODEOWNERS\` in **${s.projectName}** (default branch \`${base}\`) and help me update the repository owners deterministically:`,
          '',
          '- Show me the current `.github/CODEOWNERS` rules and owners first.',
          '- Ask which GitHub `@username` or `@org/team` handles should own `*` (or specific paths like `/.github/workflows/`).',
          '- Reminder: GitHub **Collaborator roles** (`Read` / `Write` / `Maintain` / `Admin`) are managed directly on GitHub under **Settings → Collaborators & teams** — not in this file.',
          `- Make the edit on a new branch and open a **Draft PR** (do not push directly to \`${base}\`).`,
        ].join('\n'),
        'Asked Antigravity to inspect and update .github/CODEOWNERS via Draft PR…',
      );
    });
    const syncApplyBtn = () => {
      const btn = document.getElementById('btn-setup-repo-governance') as HTMLButtonElement | null;
      if (!btn) return;
      const n = ghProtectionDirty.size + ghRequiredChecksDirty.size;
      btn.textContent = n > 0 ? `Apply ${n} change${n === 1 ? '' : 's'}` : 'No changes';
      btn.classList.toggle('primary', n > 0);
      btn.disabled = isRunning || !g.ghAuthenticated || n === 0;
    };
    body.querySelectorAll<HTMLInputElement>('input[data-gh-protect-rule]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const key = inp.dataset.ghProtectRule || '';
        if (!key) return;
        if (inp.checked) selectedGhProtectionRules.add(key);
        else selectedGhProtectionRules.delete(key);
        if (ghProtectionDirty.has(key)) ghProtectionDirty.delete(key);
        else ghProtectionDirty.add(key);
        syncApplyBtn();
      });
    });
    body.querySelectorAll<HTMLInputElement>('input[data-gh-req-check]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const name = inp.dataset.ghReqCheck || '';
        if (!name) return;
        if (inp.checked) selectedGhRequiredChecks.add(name);
        else selectedGhRequiredChecks.delete(name);
        if (ghRequiredChecksDirty.has(name)) ghRequiredChecksDirty.delete(name);
        else ghRequiredChecksDirty.add(name);
        syncApplyBtn();
      });
    });
    document.getElementById('btn-setup-repo-governance')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-setup-repo-governance') as HTMLButtonElement | null;
      const dirtyCount = ghProtectionDirty.size + ghRequiredChecksDirty.size;
      if (dirtyCount === 0) return;
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Applying…';
      }
      try {
        const payload: Record<string, unknown> = { applyOnlyProvided: true };
        for (const key of ghProtectionDirty) {
          payload[key] = selectedGhProtectionRules.has(key);
        }
        if (ghRequiredChecksDirty.size > 0) {
          payload.replaceRequiredChecks = true;
          payload.requiredCheckContexts = Array.from(selectedGhRequiredChecks);
        }
        const res = await callAppTool('app_setup_repo_governance', payload);
        const out = res.structuredContent as { ok?: boolean; error?: string; applied?: string[] } | undefined;
        if (!res.isError && out?.ok) {
          ghProtectionDirty.clear();
          ghRequiredChecksDirty.clear();
          showToast(`Applied ${out.applied?.length || dirtyCount} protection change(s).`);
          void loadGhSecurityHygiene(true);
        } else {
          showToast(out?.error || 'Could not configure repo protection and workflows.');
        }
      } finally {
        syncApplyBtn();
      }
    });

    document.getElementById('btn-gh-clean-merged')?.addEventListener('click', async () => {
      const res = await callAppTool('app_clean_merged_branches', {});
      const data = res.structuredContent as
        | (PipeGravitySnapshot & {
            cleanupResult?: {
              deletedBranches: string[];
              unmergedBranches: string[];
              keptReasons?: Record<string, string>;
              unmergedDetails?: Array<{
                name: string;
                reason: string;
                lastCommitDate?: string;
                lastCommitSubject?: string;
                hasRemote?: boolean;
              }>;
            };
          })
        | undefined;
      if (data) applySnapshot(data);
      const cr = data?.cleanupResult;
      const details = Array.isArray(cr?.unmergedDetails) && cr!.unmergedDetails.length > 0
        ? cr!.unmergedDetails
        : (cr?.unmergedBranches || []).map((name) => ({
            name,
            reason: cr?.keptReasons?.[name] || 'unmerged',
            lastCommitDate: data?.git?.branchMeta?.[name]?.lastCommitDate || '',
            lastCommitSubject: data?.git?.branchMeta?.[name]?.lastCommitSubject || '',
            hasRemote: Boolean(data?.git?.branchMeta?.[name]?.hasRemote),
          }));
      leftoverBranches = details;
      selectedDiscardBranches = new Set<string>();
      confirmBatchDiscard = false;
      renderSettingsDrawer();
      const keptSummary = leftoverBranches.length
        ? ` ${leftoverBranches.length} unmerged branch${leftoverBranches.length === 1 ? '' : 'es'} left — select any to discard.`
        : '';
      showToast(`Deleted merged: ${cr?.deletedBranches?.join(', ') || 'none'}.${keptSummary}`);
    });
    const closeLeftoverModal = () => {
      leftoverBranches = [];
      selectedDiscardBranches = new Set<string>();
      confirmBatchDiscard = false;
      renderSettingsDrawer();
    };
    document.getElementById('btn-dismiss-leftover')?.addEventListener('click', closeLeftoverModal);
    document.getElementById('btn-cancel-leftover')?.addEventListener('click', closeLeftoverModal);
    body.querySelectorAll<HTMLInputElement>('[data-check-discard-branch]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const bName = chk.dataset.checkDiscardBranch || '';
        if (!bName) return;
        if (chk.checked) selectedDiscardBranches.add(bName);
        else selectedDiscardBranches.delete(bName);
        confirmBatchDiscard = false;
        renderSettingsDrawer();
      });
    });
    document.getElementById('btn-req-batch-discard')?.addEventListener('click', () => {
      if (selectedDiscardBranches.size === 0) return;
      confirmBatchDiscard = true;
      renderSettingsDrawer();
    });
    document.getElementById('btn-cancel-batch-discard')?.addEventListener('click', () => {
      confirmBatchDiscard = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-confirm-batch-discard')?.addEventListener('click', async () => {
      const targets = Array.from(selectedDiscardBranches);
      confirmBatchDiscard = false;
      if (targets.length === 0) return;
      const res = await callAppTool('app_discard_local_branch', {
        branchNames: targets,
        confirmed: true,
      });
      const data = res.structuredContent as
        | (PipeGravitySnapshot & {
            discardResult?: { ok: boolean; deletedBranches?: string[]; error?: string };
          })
        | undefined;
      if (data) applySnapshot(data);
      const deleted = data?.discardResult?.deletedBranches || [];
      if (deleted.length > 0) {
        const delSet = new Set(deleted);
        leftoverBranches = leftoverBranches.filter((b) => !delSet.has(b.name));
        for (const d of deleted) selectedDiscardBranches.delete(d);
        showToast(`Discarded ${deleted.length} branch${deleted.length === 1 ? '' : 'es'}: ${deleted.join(', ')}.`);
      } else {
        showToast(data?.discardResult?.error || 'Could not discard selected branches.');
      }
      renderSettingsDrawer();
    });
    document.getElementById('btn-gh-login-web')?.addEventListener('click', async () => {
      ghLoginInFlight = true;
      ghLoginCode = '';
      ghLoginUrl = '';
      renderSettingsDrawer();
      const res = await callAppTool('app_github_login_web', { action: 'start' });
      const data = res.structuredContent as { status?: string; code?: string; verificationUrl?: string; error?: string } | undefined;
      if (res.isError || data?.status === 'failed') {
        ghLoginInFlight = false;
        stopGhLoginPolling();
        renderSettingsDrawer();
        showToast(data?.error || 'Could not start GitHub browser sign-in.');
        return;
      }
      ghLoginCode = data?.code || '';
      ghLoginUrl = data?.verificationUrl || '';
      renderSettingsDrawer();
      stopGhLoginPolling();
      ghLoginPollTimer = window.setInterval(async () => {
        const pollRes = await callAppTool('app_github_login_web', { action: 'status' });
        const st = pollRes.structuredContent as
          | { status?: string; code?: string; verificationUrl?: string; error?: string; snapshot?: PipeGravitySnapshot }
          | undefined;
        let dirty = false;
        if (st?.code && st.code !== ghLoginCode) {
          ghLoginCode = st.code;
          dirty = true;
        }
        if (st?.verificationUrl && st.verificationUrl !== ghLoginUrl) {
          ghLoginUrl = st.verificationUrl;
          dirty = true;
        }
        if (st?.status === 'completed') {
          stopGhLoginPolling();
          ghLoginInFlight = false;
          ghLoginCode = '';
          ghLoginUrl = '';
          if (st.snapshot) {
            applySnapshot(st.snapshot);
            ensureSettingsDraft(true);
          } else {
            const refreshed = await callAppTool('app_get_status', {});
            if (refreshed.structuredContent) {
              applySnapshot(refreshed.structuredContent as unknown as PipeGravitySnapshot);
              ensureSettingsDraft(true);
            }
          }
          renderSettingsDrawer();
          showToast('GitHub connected with workflow scope.');
          return;
        }
        if (st?.status === 'failed' || st?.status === 'cancelled') {
          stopGhLoginPolling();
          ghLoginInFlight = false;
          ghLoginCode = '';
          ghLoginUrl = '';
          renderSettingsDrawer();
          if (st.status === 'failed') showToast(st.error || 'GitHub sign-in failed.');
          return;
        }
        if (dirty) renderSettingsDrawer();
      }, 1200);
    });
    document.getElementById('btn-gh-cancel-login')?.addEventListener('click', async () => {
      stopGhLoginPolling();
      ghLoginInFlight = false;
      ghLoginCode = '';
      ghLoginUrl = '';
      await callAppTool('app_github_login_web', { action: 'cancel' });
      renderSettingsDrawer();
      showToast('GitHub sign-in cancelled.');
    });
    document.getElementById('btn-gh-copy-code')?.addEventListener('click', async () => {
      if (!ghLoginCode) return;
      try {
        await navigator.clipboard.writeText(ghLoginCode);
        showToast(`Copied code ${ghLoginCode}`);
      } catch {
        showToast(`Code: ${ghLoginCode}`);
      }
    });
    document.getElementById('btn-gh-req-disconnect')?.addEventListener('click', () => {
      confirmDisconnectGhApp = true;
      confirmRemoveGhAccount = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-gh-cancel-disconnect')?.addEventListener('click', () => {
      confirmDisconnectGhApp = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-gh-confirm-disconnect')?.addEventListener('click', async () => {
      confirmDisconnectGhApp = false;
      const res = await callAppTool('app_save_settings', { githubAccount: '', github: { account: '' } });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
      }
      renderSettingsDrawer();
      showToast('Unpinned GitHub account from this workspace (login on this computer untouched).');
    });
    document.getElementById('btn-gh-req-remove')?.addEventListener('click', () => {
      confirmRemoveGhAccount = true;
      confirmDisconnectGhApp = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-gh-cancel-remove')?.addEventListener('click', () => {
      confirmRemoveGhAccount = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-gh-confirm-remove')?.addEventListener('click', async () => {
      const target = (draft.githubAccount || g.ghLogin || '').trim();
      confirmRemoveGhAccount = false;
      if (!target) return;
      ghLogoutInFlight = true;
      renderSettingsDrawer();
      const res = await callAppTool('app_logout_github_account', { login: target });
      ghLogoutInFlight = false;
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
      }
      renderSettingsDrawer();
      showToast(res.isError ? `Could not remove @${target}.` : `Removed @${target} from gh on this computer.`);
    });
    document.getElementById('btn-gh-refresh-accounts')?.addEventListener('click', async () => {
      const res = await callAppTool('app_get_status', {});
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
      }
      renderSettingsDrawer();
      showToast('Refreshed GitHub accounts.');
    });

    const ghAcctSel = document.getElementById('set-gh-account') as HTMLSelectElement | null;
    ghAcctSel?.addEventListener('change', async () => {
      const targetAcct = ghAcctSel.value.trim();
      draft.githubAccount = targetAcct;
      const res = await callAppTool('app_save_settings', { githubAccount: targetAcct });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
        renderSettingsDrawer();
      }
      showToast(
        targetAcct
          ? `Workspace GitHub account set to @${targetAcct} (global gh unchanged).`
          : 'Using default active gh account for this workspace.',
      );
    });

    document.getElementById('btn-toggle-remote-url')?.addEventListener('click', () => {
      showRemoteForm = !showRemoteForm;
      confirmDisconnectRemote = false;
      if (showRemoteForm) {
        remoteUrlDraft = g.remoteUrl || '';
        showPublishForm = false;
      }
      renderSettingsDrawer();
    });
    const remoteInp = document.getElementById('remote-url-input') as HTMLInputElement | null;
    remoteInp?.addEventListener('input', () => {
      remoteUrlDraft = remoteInp.value;
    });
    document.getElementById('btn-cancel-remote-url')?.addEventListener('click', () => {
      showRemoteForm = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-save-remote-url')?.addEventListener('click', async () => {
      const targetUrl = (remoteInp?.value || remoteUrlDraft || '').trim();
      if (!targetUrl) {
        showToast('Enter a Git repository URL first.');
        return;
      }
      const res = await callAppTool('app_github_collab', {
        action: 'connect_remote',
        remoteUrl: targetUrl,
      });
      const snap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
      if (snap) {
        showRemoteForm = false;
        remoteUrlDraft = '';
        applySnapshot(snap);
        renderSettingsDrawer();
      }
      const cr = snap?.collabResult;
      showToast(cr?.ok ? cr.message || 'Connected Git remote.' : cr?.error || 'Could not connect remote.');
    });

    document.getElementById('btn-req-disconnect-remote')?.addEventListener('click', () => {
      confirmDisconnectRemote = true;
      showRemoteForm = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-cancel-disconnect-remote')?.addEventListener('click', () => {
      confirmDisconnectRemote = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-confirm-disconnect-remote')?.addEventListener('click', async () => {
      confirmDisconnectRemote = false;
      const res = await callAppTool('app_github_collab', {
        action: 'disconnect_remote',
      });
      const snap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
      if (snap) {
        applySnapshot(snap);
        renderSettingsDrawer();
      }
      const cr = snap?.collabResult;
      showToast(cr?.ok ? cr.message || 'Disconnected Git remote.' : cr?.error || 'Could not disconnect remote.');
    });

    document.getElementById('btn-toggle-publish')?.addEventListener('click', () => {
      showPublishForm = !showPublishForm;
      if (showPublishForm) showRemoteForm = false;
      renderSettingsDrawer();
    });
    const pubNameInp = document.getElementById('pub-repo-name') as HTMLInputElement | null;
    pubNameInp?.addEventListener('input', () => {
      publishRepoNameDraft = pubNameInp.value;
    });
    const pubVisSel = document.getElementById('pub-repo-vis') as HTMLSelectElement | null;
    pubVisSel?.addEventListener('change', () => {
      publishVisibilityDraft = pubVisSel.value === 'public' ? 'public' : 'private';
    });
    document.getElementById('btn-confirm-publish')?.addEventListener('click', async () => {
      const res = await callAppTool('app_github_collab', {
        action: 'publish_repo',
        repoName: publishRepoNameDraft,
        visibility: publishVisibilityDraft,
      });
      if (res.structuredContent) {
        showPublishForm = false;
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
      const cRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)?.collabResult;
      showToast(cRes?.ok ? cRes.message || 'Published to GitHub!' : cRes?.error || 'Publish failed.');
      if (cRes?.ok && cRes.repoUrl) void openUrlOrPane(cRes.repoUrl);
    });

    document.getElementById('btn-fork-repo')?.addEventListener('click', async () => {
      showToast('Forking repository…');
      const res = await callAppTool('app_github_collab', { action: 'fork_repo' });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      const cRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)?.collabResult;
      showToast(cRes?.ok ? cRes.message || 'Forked!' : cRes?.error || 'Fork failed.');
    });

    document.getElementById('btn-sync-upstream')?.addEventListener('click', async () => {
      showToast('Syncing upstream…');
      const res = await callAppTool('app_github_collab', { action: 'sync_upstream' });
      const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
      mergeConflictHint = Boolean(nextSnap?.collabResult?.conflictDetected);
      if (nextSnap) applySnapshot(nextSnap);
      showToast(
        nextSnap?.collabResult?.ok
          ? nextSnap.collabResult.message || 'Synced upstream!'
          : nextSnap?.collabResult?.error || 'Sync failed.',
      );
    });

    document.getElementById('btn-ask-gh-auth')?.addEventListener('click', () => {
      void sendPromptToAgent(
        'Please check if GitHub CLI (`gh`) is installed and walk me through signing into GitHub so I can back up repositories and open Pull Requests in PipeGravity.',
        'Asked agent to help sign into GitHub.',
      );
    });
    document.getElementById('btn-ask-merge-help')?.addEventListener('click', () => {
      mergeConflictHint = false;
      void sendPromptToAgent(
        `My branch \`${g.branch}\` in \`${snapshot?.workspace || ''}\` had overlapping edits when syncing with upstream. Please help merge cleanly.`,
        'Asked agent to help resolve merge.',
      );
    });
    return;
  }

  /* ---------------- SCOPE 3: QUALITY (Feature Roadmap & Automated App Health Checks) ---------------- */
  /* ---------------- SCOPE 3: CLOUD / KEYLESS WIF (Provider-First Setup, Live URLs & Workspace Google Cloud) ---------------- */
  if (settingsScope === 'hosting') {
    const activeProvider: 'firebase' | 'cloudrun' | 'custom' =
      selectedHostingProvider !== null
        ? selectedHostingProvider
        : s.ecosystem.cloud.activeProvider === 'google-cloud-run' ||
            s.ecosystem.cloud.gcloud.hasCloudRunConfig
          ? 'cloudrun'
          : s.ecosystem.cloud.activeProvider.startsWith('firebase') ||
              s.ecosystem.cloud.firebase.configured
            ? 'firebase'
            : (draft.prodUrl || draft.deployProd) && !draft.gcpAccount && !draft.gcpProjectId
              ? 'custom'
              : 'firebase';

    if (activeProvider !== 'custom') {
      if (!cloudAccountsLoaded && !cloudAccountsLoading) {
        void loadCloudAccounts(false);
      } else if (
        draft.gcpAccount &&
        !cloudProjectsByAccount[draft.gcpAccount] &&
        !cloudProjectsAttempted.has(draft.gcpAccount) &&
        !cloudProjectsLoading &&
        !cloudReauthRequired
      ) {
        void loadCloudProjects(draft.gcpAccount, false, { skipInitialRender: true });
      }
      if (draft.gcpAccount && draft.gcpProjectId && !cloudReauthRequired) {
        const resKey = cloudResourceCacheKey(draft.gcpAccount, draft.gcpProjectId);
        if (
          !cloudResourcesByKey[resKey] &&
          !cloudResourcesAttempted.has(resKey) &&
          cloudResourcesLoadingKey !== resKey &&
          !cloudResourcesError
        ) {
          void loadCloudResources(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion, false, {
            skipInitialRender: true,
          });
        }
      }
    }

    const activeResKey =
      draft.gcpAccount && draft.gcpProjectId
        ? cloudResourceCacheKey(draft.gcpAccount, draft.gcpProjectId)
        : '';
    const discoveredResources = activeResKey ? cloudResourcesByKey[activeResKey] || null : null;
    const isResourcesLoading = Boolean(activeResKey && cloudResourcesLoadingKey === activeResKey);
    const activeRegionFilter =
      activeProvider === 'cloudrun' && draft.gcpRegion && !showAllCloudRegions
        ? draft.gcpRegion.trim().toLowerCase()
        : '';
    const matchesRegion = (r: string) =>
      !activeRegionFilter || !r || r.trim().toLowerCase() === activeRegionFilter;
    const visibleServices = discoveredResources
      ? discoveredResources.services.filter((svc) => matchesRegion(svc.region))
      : [];
    const visibleJobs = discoveredResources
      ? discoveredResources.jobs.filter((job) => matchesRegion(job.region))
      : [];
    const visibleSqlInstances = discoveredResources
      ? discoveredResources.sqlInstances.filter((sql) => matchesRegion(sql.region))
      : [];
    const allCloudRunCount = discoveredResources
      ? discoveredResources.services.length +
        discoveredResources.jobs.length +
        discoveredResources.sqlInstances.length
      : 0;
    const visibleCloudRunCount =
      visibleServices.length + visibleJobs.length + visibleSqlInstances.length;
    const otherRegionCount = Math.max(0, allCloudRunCount - visibleCloudRunCount);
    const scopedDiscoveredCount = discoveredResources
      ? activeProvider === 'firebase'
        ? discoveredResources.hostingSites.length
        : visibleCloudRunCount
      : 0;
    const hasBoundSlot = Boolean(
      draft.prodUrl || draft.stageUrl || draft.prodService || draft.stageService,
    );

    const accountOptions = Array.from(
      new Set([...cloudAccounts.map((a) => a.account), ...(draft.gcpAccount ? [draft.gcpAccount] : [])]),
    );
    const projectsLoadedForAccount = Boolean(
      draft.gcpAccount && Array.isArray(cloudProjectsByAccount[draft.gcpAccount]),
    );
    const projectsForAccount = draft.gcpAccount
      ? cloudProjectsByAccount[draft.gcpAccount] || []
      : [];
    const hasZeroProjects =
      projectsLoadedForAccount &&
      projectsForAccount.length === 0 &&
      !cloudProjectsLoading &&
      !cloudReauthRequired;
    const hasCustomProject = Boolean(
      draft.gcpProjectId && !projectsForAccount.some((p) => p.projectId === draft.gcpProjectId),
    );
    const showManualProjectInput = showManualGcpProject || hasCustomProject;
    const isCustomRegion = Boolean(draft.gcpRegion && !COMMON_GCP_REGIONS.includes(draft.gcpRegion));
    const showCustomRegionInput = showCustomGcpRegion || isCustomRegion;
    if ((hasZeroProjects || showCreateGcpProject) && !newGcpProjectIdDraft) {
      newGcpProjectIdDraft = suggestGcpProjectId(s.projectName);
    }

    const usesCloudRunSource =
      /gcloud\s+run\s+deploy\b[^\n]*--source\b/i.test(`${draft.deployStage || ''}\n${draft.deployProd || ''}`);
    const showGcloudIgnoreHint = usesCloudRunSource && s.hasGcloudIgnore === false;

    const cloudConn = resolveCloudConnectionState({
      account: draft.gcpAccount || s.cloud?.gcpAccount || '',
      projectId: draft.gcpProjectId || s.cloud?.gcpProjectId || '',
      region: draft.gcpRegion || s.cloud?.gcpRegion || '',
      stageService: draft.stageService || s.cloud?.stageService || '',
      prodService: draft.prodService || s.cloud?.prodService || '',
      stageWorkflow: s.workflows?.stage?.file || '',
      prodWorkflow: s.workflows?.prod?.file || '',
      skipServiceLink: cloudSkipServiceLink,
    });

    if (
      snapshot?.git.isRepo &&
      snapshot.git.remoteUrl &&
      (!snapshot.git.remoteHostType || snapshot.git.remoteHostType === 'github') &&
      wifLinkWorkspace !== snapshot.workspace &&
      !wifLinkLoading
    ) {
      void loadWifLinkStatus(false);
    }

    const renderWifLinkCard = (): string => {
      if (!snapshot?.git.isRepo || !snapshot.git.remoteUrl) return '';
      if (snapshot.git.remoteHostType && snapshot.git.remoteHostType !== 'github') return '';
      if (wifLinkLoading && !wifLinkStatus) {
        return `<div class="pg-subcard" data-wif-card="loading">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">GitHub → Google Cloud (Keyless WIF)</strong>
            <span class="pg-badge">Checking…</span>
          </div>
          <div class="pg-subtitle" style="font-size:11px;">Reading GitHub Actions variables &amp; secret names only…</div>
        </div>`;
      }
      const st = wifLinkStatus;
      if (!st) return '';
      if (st.state === 'linked') {
        return `<div class="pg-subcard" data-wif-card="linked">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">GitHub → Google Cloud</strong>
            <div class="pg-actions-row" style="gap:4px;">
              <span class="pg-badge success">GitHub → GCP Linked ✓</span>
              <button id="btn-wif-recheck" class="pg-header-icon-btn" type="button" title="Re-check WIF status" aria-label="Re-check WIF status">${ICONS.reload}</button>
            </div>
          </div>
          <div class="pg-field-grid">
            ${st.repoSlug ? `<label class="pg-field-label">Repository<input class="pg-input mono" type="text" readonly value="${escapeHtml(st.repoSlug)}" /></label>` : ''}
            ${st.projectId ? `<label class="pg-field-label">Project<input class="pg-input mono" type="text" readonly value="${escapeHtml(st.projectId)}" /></label>` : ''}
            ${st.region ? `<label class="pg-field-label">Region<input class="pg-input mono" type="text" readonly value="${escapeHtml(st.region)}" /></label>` : ''}
            ${st.deploySa ? `<label class="pg-field-label">Deploy Service Account<input class="pg-input mono" type="text" readonly value="${escapeHtml(st.deploySa)}" /></label>` : ''}
          </div>
          ${
            st.driftWarnings?.length > 0
              ? `<div class="pg-subtitle" style="font-size:11px;color:var(--pg-warning);">⚠ ${escapeHtml(st.driftWarnings.join(' '))}</div>`
              : ''
          }
          ${
            cloudConn.state === 'connected'
              ? ''
              : `<div class="pg-actions-row nowrap">
                   <button id="btn-wif-disconnect" class="pg-btn" type="button">Disconnect</button>
                 </div>`
          }
        </div>`;
      }
      if (st.state === 'missing_secrets') {
        return `<div class="pg-subcard" data-wif-card="missing_secrets">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">GitHub → Google Cloud</strong>
            <div class="pg-actions-row" style="gap:4px;">
              <span class="pg-badge warning">Missing Secrets (${st.missingSecrets.length})</span>
              <button id="btn-wif-recheck" class="pg-header-icon-btn" type="button" title="Re-check secrets" aria-label="Re-check secrets">${ICONS.reload}</button>
            </div>
          </div>
          <div class="pg-subtitle" style="font-size:11px;">WIF variables are configured. Add these secret <strong>names</strong> in GitHub (PipeGravity never reads or asks for secret values):</div>
          <div style="display:flex;flex-wrap:wrap;gap:5px;">
            ${st.missingSecrets.map((name) => `<span class="pg-badge warning mono">${escapeHtml(name)}</span>`).join('')}
          </div>
          <div class="pg-actions-row nowrap">
            ${st.secretsSettingsUrl ? `<button class="pg-btn primary" data-ext-url="${escapeHtml(st.secretsSettingsUrl)}" type="button">Open GitHub Secrets ↗</button>` : ''}
            <button id="btn-wif-disconnect" class="pg-btn" type="button">Disconnect</button>
          </div>
        </div>`;
      }
      const pv = st.preview;
      return `<div class="pg-subcard" data-wif-card="unlinked">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">GitHub → Google Cloud (Keyless WIF)</strong>
          <div class="pg-actions-row" style="gap:4px;">
            <span class="pg-badge">Not linked</span>
            <button id="btn-wif-recheck" class="pg-header-icon-btn" type="button" title="Re-check WIF status" aria-label="Re-check WIF status">${ICONS.reload}</button>
          </div>
        </div>
        ${
          st.readError
            ? `<div class="pg-subtitle" style="font-size:11px;color:var(--pg-warning);">${escapeHtml(st.readError)}</div>`
            : `<div class="pg-subtitle" style="font-size:11px;">Set up keyless OIDC deploys with zero JSON keys and no <code>owner</code>/<code>editor</code> roles.</div>`
        }
        ${
          !wifShowPreview
            ? `<div class="pg-actions-row nowrap">
                 <button id="btn-wif-open-preview" class="pg-btn primary" type="button">Link GitHub → Google Cloud (One-Time)</button>
               </div>`
            : `<div class="pg-subcard" style="background:var(--pg-bg-elevated);padding:9px 10px;gap:6px;">
                 <div class="pg-card-head">
                   <strong style="font-size:11.5px;">What will be created / reused</strong>
                   <button id="btn-wif-close-preview" class="pg-pub-link-btn" type="button" style="font-size:10.5px;">Cancel</button>
                 </div>
                 ${
                   pv?.ok
                     ? `<ul style="margin:0;padding-left:16px;font-size:11px;color:var(--pg-text-secondary);display:flex;flex-direction:column;gap:4px;">
                          ${pv.items.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}
                        </ul>`
                     : `<div class="pg-subtitle" style="font-size:11px;color:var(--pg-warning);">${escapeHtml(pv?.error || 'Select a GitHub repository and Google Cloud project first.')}</div>`
                 }
                 ${
                   st.driftWarnings?.length > 0
                     ? `<div class="pg-subtitle" style="font-size:11px;color:var(--pg-warning);">⚠ ${escapeHtml(st.driftWarnings.join(' '))}</div>`
                     : ''
                 }
                 <div class="pg-actions-row nowrap">
                   <button id="btn-wif-confirm-preview" class="pg-btn primary" ${!pv?.ok ? 'disabled' : ''} type="button">${wifConfirmedPreview ? 'Copy Setup Summary' : 'Confirm & Link'}</button>
                   ${st.secretsSettingsUrl ? `<button class="pg-btn" data-ext-url="${escapeHtml(st.secretsSettingsUrl)}" type="button">GitHub Variables ↗</button>` : ''}
                 </div>
               </div>`
        }
      </div>`;
    };

    const wfMap = s.workflows as
      | { ci?: { file?: string }; stage?: { file?: string }; prod?: { file?: string }; rollback?: { file?: string } }
      | undefined;
    const detectedStageWf = String(wfMap?.stage?.file || '').trim();
    const detectedProdWf = String(wfMap?.prod?.file || '').trim();
    const detectedRollbackWf = String(wfMap?.rollback?.file || '').trim();
    const detectedCiWf =
      String(wfMap?.ci?.file || '').trim() ||
      (ciStatusCache?.workspace === snapshot?.workspace
        ? (ciStatusCache?.releaseState?.steps?.target_ci as { workflowFile?: string } | undefined)?.workflowFile || ''
        : '') || '';
    const hasExistingDeployWorkflows = Boolean(detectedStageWf && detectedProdWf);

    const readiness = ghHostingReadinessCache?.workspace === snapshot?.workspace ? ghHostingReadinessCache : null;
    if (!readiness && !ghHostingReadinessLoading && g.remoteUrl) {
      void loadGhHostingReadiness(false);
    }
    const readinessGaps = Array.isArray(readiness?.gaps) ? readiness!.gaps! : [];

    const buildHostingAgnosticPrompt = () => {
      const base = s.baseBranch || g.defaultBranch || 'main';
      if (hasExistingDeployWorkflows) {
        const existingList = [
          detectedCiWf ? `- **CI:** \`.github/workflows/${detectedCiWf}\`` : null,
          `- **Staging:** \`.github/workflows/${detectedStageWf}\``,
          `- **Production:** \`.github/workflows/${detectedProdWf}\``,
          detectedRollbackWf ? `- **Rollback:** \`.github/workflows/${detectedRollbackWf}\`` : null,
        ].filter(Boolean);
        const gapLines =
          readinessGaps.length > 0
            ? [
                '',
                '### Detected Gaps (Zero-Secret Scan)',
                ...readinessGaps.map((gap) => `- **${gap.label}:** ${gap.detail}`),
              ]
            : [];
        return [
          `Manage the hosting provider connection in **GitHub** for **${s.projectName}** (default branch \`${base}\`) using the existing deployment workflows:`,
          '',
          ...existingList,
          ...gapLines,
          '',
          '### What to do (do NOT recreate the workflows from scratch)',
          '- Inspect the existing `.github/workflows/*.yml` files listed above and list every hosting variable (`vars.*`), secret (`secrets.*`), and GitHub Environment (`staging`, `production`) they reference.',
          '- Prefer **keyless OIDC / WIF** auth (never create or store static service-account JSON keys).',
          '- Never print or log secret values.',
          detectedRollbackWf
            ? '- Verify rollback stays independent of CI and Staging locks.'
            : '- Optionally add `.github/workflows/rollback-production.yml` (`4 · Rollback Production`, always unlocked with a `ROLLBACK-PRODUCTION` confirmation input).',
          '- Open any workflow or config changes on a new branch as a **Draft PR** (do not push directly to `' + base + '`).',
        ].join('\n');
      }
      return [
        `Set up GitHub Actions deployment workflows for **${s.projectName}** (default branch \`${base}\`) following PipeGravity's hosting-agnostic 4-workflow standard:`,
        '',
        '1. **`.github/workflows/pr-validation.yml`** — display name `1 · Pull Request & Main Checks`',
        '   - Runs on `pull_request` to `' + base + '` (single heavy CI pass per PR; do not re-run full CI on deploy/promote).',
        '   - Keep least-privilege `permissions: contents: read` and pinned 40-char action SHAs.',
        '',
        '2. **`.github/workflows/deploy-staging.yml`** — display name `2 · Deploy to Staging`',
        '   - Manual `workflow_dispatch` (or gated post-merge trigger) deploying the exact commit SHA to the **staging** GitHub Environment.',
        '   - Fails closed unless required checks on the target HEAD SHA passed.',
        '   - Add a `run-name:` showing target + ref, and include a post-deploy smoke/health check.',
        '',
        '3. **`.github/workflows/promote-production.yml`** — display name `3 · Promote to Production`',
        '   - Manual `workflow_dispatch` requiring an explicit confirmation input (`PROMOTE-PRODUCTION`).',
        '   - Targets the **production** GitHub Environment; waits for Staging to succeed (never runs while Staging is active or failed).',
        '   - Promotes the verified Staging artifact/digest whenever supported by the host, with a post-deploy health check.',
        '',
        '4. **`.github/workflows/rollback-production.yml`** — display name `4 · Rollback Production`',
        '   - Manual `workflow_dispatch` requiring an explicit confirmation input (`ROLLBACK-PRODUCTION`).',
        '   - **Never** lock on CI or Staging runs — emergency rollback must always remain available.',
        '   - Restores the previous known-good Production revision/deployment and runs a health check.',
        '',
        '### Hosting & Secrets Convention',
        '- Keep **all** hosting config, credentials, and keys in **GitHub** (never in local plugin state):',
        '  - Repo/Environment **Variables** (`vars.*`) for project/app IDs, regions, service names, and public URLs.',
        '  - Repo/Environment **Secrets** (`secrets.*`) for API keys, tokens, or DB URLs.',
        '  - GitHub **Environments** (`staging`, `production`) for protection rules, required reviewers, and live URLs.',
        '- Detect my hosting provider (Cloud Run, Firebase Hosting/App Hosting, Vercel, Netlify, AWS, Fly, Railway, etc.) from this repo — or ask me which host I use before writing the deploy steps.',
        '- Open the changes on a new branch as a **Draft PR** (do not push directly to `' + base + '`).',
      ].join('\n');
    };

    const wfCheckRow = (label: string, file: string, fallback: string) =>
      file
        ? `<span>✓ <strong>${escapeHtml(label)}</strong> <code style="font-size:9.5px;opacity:0.8;">${escapeHtml(file)}</code></span>`
        : `<span style="opacity:0.65;">○ <strong>${escapeHtml(label)}</strong> <code style="font-size:9.5px;opacity:0.8;">${escapeHtml(fallback)}</code></span>`;

    // Hosting tab lists strictly hosting/deployment workflows (pure CI workflows live in Settings -> Git).
    const detectedHostingWfCount = [detectedStageWf, detectedProdWf, detectedRollbackWf].filter(Boolean).length;
    const consistencyNotes = Array.isArray(readiness?.consistencyNotes) ? readiness.consistencyNotes : [];
    const consistencyHtml = consistencyNotes.length > 0
      ? `<div data-workflow-consistency="1" style="display:flex;flex-direction:column;gap:4px;padding-top:6px;border-top:1px solid var(--pg-border);font-size:10px;color:var(--pg-text-secondary);">
           <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
             <strong style="font-size:10.5px;color:var(--pg-warning);">${consistencyNotes.length} consistency note${consistencyNotes.length === 1 ? '' : 's'}</strong>
             ${allowMsg ? `<button id="btn-fix-consistency-chat" class="pg-pub-link-btn" type="button" style="font-size:10px;">Fix in chat</button>` : ''}
           </div>
           ${consistencyNotes.map((n) => `<div style="line-height:1.35;">• <strong>${escapeHtml(n.label)}</strong> — ${escapeHtml(n.detail)}</div>`).join('')}
         </div>`
      : '';
    const hostingWorkflowsDetailsHtml = `<div class="pg-subcard" data-hosting-details="workflows">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">${hasExistingDeployWorkflows ? 'Hosting Workflows' : 'Deployment Workflows (Any Host)'}</strong>
          <span class="pg-badge" style="font-size:9.5px;font-weight:500;">${detectedHostingWfCount}/3 detected</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px;">
          <div class="pg-subtitle" style="font-size:11px;line-height:1.4;">
            ${
              hasExistingDeployWorkflows
                ? 'Deployment workflows for Staging, Production, and Rollback:'
                : "Works with Cloud Run, Firebase, Vercel, Netlify, AWS, Fly, or any host. Generate the hosting workflows matching PipeGravity's proven pipeline:"
            }
          </div>
          <div style="display:flex;flex-direction:column;gap:3px;font-size:10.5px;color:var(--pg-text-secondary);">
            ${wfCheckRow('Deploy to Staging', detectedStageWf, 'deploy-staging.yml')}
            ${wfCheckRow('Promote to Production', detectedProdWf, 'promote-production.yml')}
            ${wfCheckRow('Rollback Production', detectedRollbackWf, 'rollback-production.yml')}
          </div>
          ${consistencyHtml}
          <div class="pg-actions-row" style="flex-wrap:nowrap;justify-content:flex-end;gap:5px;padding-top:4px;border-top:1px solid var(--pg-border);align-items:center;">
            ${allowMsg ? `<button id="btn-send-agnostic-wf-prompt" class="pg-btn primary" type="button" style="height:28px;font-size:11px;white-space:nowrap;" title="${hasExistingDeployWorkflows ? 'Audit &amp; manage hosting workflows in chat' : 'Generate hosting workflows in chat'}">${ICONS.sparkles} ${hasExistingDeployWorkflows ? 'Manage' : 'Build'}</button>` : ''}
            <button id="btn-copy-agnostic-wf-prompt" class="pg-btn" type="button" style="width:28px;height:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;" title="Copy hosting workflow prompt" aria-label="Copy prompt">${ICONS.copy}</button>
          </div>
        </div>
      </div>`;

    const stageLiveUrl = String(draft.stageUrl || s.stageUrl || '').trim();
    const prodLiveUrl = String(draft.prodUrl || s.prodUrl || '').trim();
    const ciLive = ciStatusCache?.workspace === snapshot?.workspace ? ciStatusCache : null;
    const stageActiveSha = String(ciLive?.stageDeployedSha || ciLive?.stageLastSuccessRun?.headSha || '').trim().slice(0, 7);
    const prodActiveSha = String(ciLive?.prodDeployedSha || ciLive?.prodLastSuccessRun?.headSha || '').trim().slice(0, 7);
    const hasEnvDrift = Boolean(stageActiveSha && prodActiveSha && stageActiveSha !== prodActiveSha);
    const boundCloud = s.cloud || { gcpAccount: '', gcpProjectId: '', gcpRegion: '' };
    const effectiveProvider = String(boundCloud.provider || readiness?.providerLabel || (boundCloud.gcpProjectId ? 'Google Cloud' : 'Not configured')).trim();
    const effectiveProject = String(boundCloud.gcpProjectId || readiness?.projectId || '').trim();
    const effectiveRegion = String(boundCloud.gcpRegion || readiness?.region || '').trim();
    const effectivePrincipal = String(boundCloud.authPrincipal || boundCloud.gcpAccount || readiness?.authPrincipal || '').trim();
    const effectiveStageSvc = String(boundCloud.stageService || '').trim();
    const effectiveProdSvc = String(boundCloud.prodService || '').trim();
    const linkedDbs = Array.isArray(boundCloud.linkedDatabases) ? boundCloud.linkedDatabases.filter(Boolean) : [];
    const linkedSites = Array.isArray(boundCloud.linkedHostingSites) ? boundCloud.linkedHostingSites.filter(Boolean) : [];
    const linkedJobsList = Array.isArray(boundCloud.linkedJobs) ? boundCloud.linkedJobs.filter(Boolean) : [];
    const hasAnyHostingBinding = Boolean(
      boundCloud.provider ||
        boundCloud.gcpAccount ||
        boundCloud.gcpProjectId ||
        boundCloud.gcpRegion ||
        boundCloud.authPrincipal ||
        effectiveStageSvc ||
        effectiveProdSvc ||
        stageLiveUrl ||
        prodLiveUrl ||
        linkedDbs.length ||
        linkedSites.length ||
        linkedJobsList.length,
    );
    const authModeLabel = String(readiness?.authModeLabel || (readiness?.usesOidc ? 'Keyless OIDC / WIF' : boundCloud.gcpAccount ? 'Local CLI session' : 'Not configured'));
    const authStatus = readiness?.authStatus || (readiness?.usesOidc ? 'connected' : 'not_connected');
    const authStatusLabel = String(
      readiness?.authStatusLabel ||
        (authStatus === 'connected' ? 'Connected' : authStatus === 'expired' ? 'Expired / Reauth needed' : 'Not connected'),
    );
    const authBadgeClass = authStatus === 'connected' ? 'success' : authStatus === 'expired' ? 'warning' : '';
    const promoteWfUrl = (() => {
      const m = String(g.remoteUrl || '').match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
      return m && detectedProdWf ? `https://github.com/${m[1]}/${m[2]}/actions/workflows/${encodeURIComponent(detectedProdWf)}` : '';
    })();

    const hasReadinessNotes = Boolean(
      readinessGaps.length > 0 ||
        readiness?.authDetail ||
        readiness?.oidcEnvNote ||
        readiness?.queryError ||
        (hasEnvDrift && promoteWfUrl),
    );
    const readinessSummaryText =
      readinessGaps.length > 0
        ? `${readinessGaps.length} gap${readinessGaps.length === 1 ? '' : 's'}`
        : readiness?.queryError
          ? 'check error'
          : '0 gaps';

    let hostingNotesDetailsHtml = '';
    const stageDbLabel = String(readiness?.stageDatabase || '').trim();
    const prodDbLabel = String(readiness?.prodDatabase || '').trim();
    const fallbackDbLabel = !stageDbLabel && !prodDbLabel ? String(readiness?.database || '').trim() : '';
    const hasEnvRow = (label: string, svc: string, sha: string, url: string, db: string, defaultUrl = '') => {
      const cleanUrl = String(url || '').trim().replace(/\/+$/, '');
      const cleanDefault = String(defaultUrl || '').trim().replace(/\/+$/, '');
      const showDefaultUrl = Boolean(cleanDefault && cleanDefault !== cleanUrl);
      return Boolean(svc || sha || url || db || defaultUrl)
        ? `<div style="display:flex;flex-direction:column;gap:2px;padding-top:4px;border-top:1px solid var(--pg-border);">
             <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;">
               <span style="display:inline-flex;align-items:center;gap:4px;flex-shrink:0;">
                 <span class="pg-subtitle" style="font-size:10px;">${escapeHtml(label)}</span>
                 ${url ? `<button class="pg-pub-link-btn" data-ext-url="${escapeHtml(url)}" type="button" style="display:inline-flex;align-items:center;padding:1px;opacity:0.85;" title="${escapeHtml(`Open ${label} (${url})`)}" aria-label="${escapeHtml(`Open ${label}`)}">${ICONS.external}</button>` : ''}
               </span>
               <span style="display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap;justify-content:flex-end;min-width:0;">
                 ${svc || sha ? `<code style="font-size:10px;">${escapeHtml([svc, sha].filter(Boolean).join(' · '))}</code>` : ''}
                 ${db ? `<code style="font-size:9.5px;opacity:0.85;" title="${escapeHtml(`${label} database`)}">db:${escapeHtml(db)}</code>` : ''}
               </span>
             </div>
             ${
               showDefaultUrl
                 ? `<div style="display:flex;justify-content:flex-end;align-items:center;gap:4px;font-size:9px;color:var(--pg-text-muted);">
                      <span>Default:</span>
                      <button class="pg-pub-link-btn" data-ext-url="${escapeHtml(defaultUrl)}" type="button" style="font-size:9px;opacity:0.85;" title="${escapeHtml(`Open default provider URL (${defaultUrl})`)}">${escapeHtml(defaultUrl.replace(/^https?:\/\//i, ''))} ↗</button>
                    </div>`
                 : ''
             }
           </div>`
        : '';
    };

    const hostingAdminOverviewSummary =
      authStatus === 'connected' ? effectiveProvider : `${effectiveProvider} · ${authStatusLabel}`;
    const environmentsReadOnlyCardHtml = `<div class="pg-subcard" data-hosting-environments-readonly="1" data-hosting-details="overview">
      <div class="pg-card-head">
        <strong style="font-size:12.5px;">Hosting Overview</strong>
        <span style="display:inline-flex;align-items:center;gap:6px;">
          <span class="pg-badge" style="font-size:9.5px;font-weight:500;">${escapeHtml(hostingAdminOverviewSummary)}</span>
          ${authStatus !== 'connected' ? `<span class="pg-badge ${authBadgeClass}">${escapeHtml(authStatusLabel)}</span>` : ''}
          <button id="btn-rescan-gh-hosting" class="pg-pub-link-btn" type="button" ${ghHostingReadinessLoading ? 'disabled' : ''}>${ghHostingReadinessLoading ? 'Checking…' : 'Refresh'}</button>
          ${readiness?.consoleUrl ? `<button class="pg-pub-link-btn" data-ext-url="${escapeHtml(readiness.consoleUrl)}" type="button">Cloud Console ↗</button>` : ''}
        </span>
      </div>
      <div style="display:flex;flex-direction:column;gap:6px;">
      ${(() => {
        if (ghHostingReadinessLoading && !readiness) {
          return `<div class="pg-subtitle" style="font-size:10.5px;">Checking hosting provider, auth status, and workflows (non-interactive, zero secrets)…</div>`;
        }
        const badges: string[] = [];
        if (readiness?.usesOidc) {
          badges.push('<span class="pg-badge success">Keyless OIDC / WIF active</span>');
        } else if (authModeLabel && authModeLabel !== 'Not configured') {
          badges.push(`<span class="pg-badge">${escapeHtml(authModeLabel)}</span>`);
        }
        if (readiness?.ready) badges.push('<span class="pg-badge success">Ready ✓</span>');
        else if (readinessGaps.length > 0) badges.push(`<span class="pg-badge warning">${readinessGaps.length} gap(s)</span>`);
        if (readiness?.usesLegacyKeys) badges.push('<span class="pg-badge danger">Static Key Detected</span>');

        const metaRows: Array<[string, string]> = [];
        metaRows.push(['Provider', effectiveProvider]);
        if (effectivePrincipal) metaRows.push(['Account / Principal', effectivePrincipal]);
        if (effectiveProject) metaRows.push(['Project / Account ID', effectiveProject]);
        if (effectiveRegion) metaRows.push(['Region', effectiveRegion]);
        if (fallbackDbLabel) metaRows.push(['Database', fallbackDbLabel]);

        const metaGridHtml = `<div style="display:grid;grid-template-columns:1fr;gap:3px;font-size:10.5px;">
               ${metaRows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;gap:8px;min-width:0;"><span class="pg-subtitle" style="font-size:10px;flex-shrink:0;">${escapeHtml(k)}</span><code style="font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;" title="${escapeHtml(v)}">${escapeHtml(v)}</code></div>`).join('')}
               ${hasEnvRow('Staging', effectiveStageSvc, stageActiveSha, stageLiveUrl, stageDbLabel, s.stageDefaultUrl || '')}
               ${hasEnvRow('Production', effectiveProdSvc, prodActiveSha, prodLiveUrl, prodDbLabel, s.prodDefaultUrl || '')}
             </div>`;
        const authDetailHtml = readiness?.authDetail && !readiness?.usesOidc
          ? `<div class="pg-subtitle" style="font-size:10px;line-height:1.35;">${escapeHtml(readiness.authDetail)}</div>`
          : '';
        const oidcEnvNoteHtml = readiness?.oidcEnvNote
          ? (() => {
              const rm = String(g.remoteUrl || '').match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
              const slug = String(readiness.repoSlug || (rm ? `${rm[1]}/${rm[2]}` : '')).trim() || '<owner>/<repo>';
              const expectedPrincipal = `attribute.repository/${slug}`;
              const expectedCond = `assertion.repository=='${slug}'`;
              return `<div style="display:flex;flex-direction:column;gap:4px;font-size:10px;line-height:1.35;color:var(--pg-text-secondary);">
                <div class="pg-subtitle" style="font-size:9.5px;">Only needed during initial setup or if a deploy fails authentication.</div>
                <div>${escapeHtml(readiness.oidcEnvNote)}</div>
                <div style="display:flex;flex-direction:column;gap:2px;font-size:9.5px;">
                  <div><strong>Expected binding:</strong> <code>${escapeHtml(expectedPrincipal)}</code></div>
                  <div><strong>Provider condition:</strong> <code>${escapeHtml(expectedCond)}</code></div>
                  <div style="opacity:0.75;">Avoid ref-pinned <code>attribute.sub/repo:${escapeHtml(slug)}:ref:...</code> — GitHub sends <code>:environment:&lt;name&gt;</code> when an <code>environment:</code> block is set.</div>
                </div>
              </div>`;
            })()
          : '';
        const gapListHtml = readinessGaps.length > 0
          ? `<div style="display:flex;flex-direction:column;gap:3px;font-size:10.5px;color:var(--pg-text-secondary);">
               ${readinessGaps.map((gap) => `<div>• <strong>${escapeHtml(gap.label)}</strong> — ${escapeHtml(gap.detail)}</div>`).join('')}
             </div>`
          : '';
        const errHtml = readiness?.queryError
          ? `<div class="pg-subtitle" style="font-size:10px;color:var(--pg-warning);">${escapeHtml(readiness.queryError)}</div>`
          : '';
        hostingNotesDetailsHtml = `<div class="pg-subcard" data-hosting-details="oidc">
             <div class="pg-card-head">
               <strong style="font-size:12.5px;">${readiness?.usesOidc ? 'Advanced: OIDC / WIF details' : 'Keyless Auth (OIDC / WIF)'}</strong>
               <span class="pg-badge ${readiness?.usesOidc ? 'success' : ''}" style="font-size:9.5px;font-weight:500;">${readiness?.usesOidc ? escapeHtml(readinessSummaryText) : 'Not configured'}</span>
             </div>
             <div class="pg-subtitle" style="font-size:10.5px;line-height:1.4;">Lets GitHub Actions sign in to your cloud with short-lived tokens instead of stored password keys — used by deploys, rollbacks, migrations, and any cloud job.</div>
             ${
               hasReadinessNotes
                 ? `<div style="display:flex;flex-direction:column;gap:5px;padding-top:4px;border-top:1px solid var(--pg-border);">
                      ${authDetailHtml}
                      ${oidcEnvNoteHtml}
                      ${gapListHtml}
                      ${errHtml}
                    </div>`
                 : ''
             }
             ${
               allowMsg
                 ? `<div class="pg-actions-row" style="flex-wrap:nowrap;justify-content:flex-end;gap:5px;padding-top:4px;border-top:1px solid var(--pg-border);align-items:center;">
                      <button id="btn-manage-wif-chat" class="pg-btn" type="button" style="height:28px;font-size:11px;white-space:nowrap;" title="${readiness?.usesOidc ? 'Manage keyless OIDC / WIF setup in chat' : 'Set up keyless OIDC / WIF in chat'}">${ICONS.shield} ${readiness?.usesOidc ? 'Manage WIF' : 'Setup WIF'}</button>
                    </div>`
                 : ''
             }
           </div>`;
        return `<div style="display:flex;flex-direction:column;gap:6px;">
          ${badges.length > 0 ? `<div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">${badges.join('')}</div>` : ''}
          ${metaGridHtml}
        </div>`;
      })()}
      <div data-hosting-edit-form="1" style="display:flex;flex-direction:column;gap:6px;padding-top:6px;border-top:1px solid var(--pg-border);">
        <div style="display:flex;flex-direction:column;gap:2px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;">
            <label for="host-edit-stage-url" class="pg-subtitle" style="font-size:10px;flex-shrink:0;">Staging URL</label>
            <input id="host-edit-stage-url" class="pg-input mono" style="height:24px;font-size:10.5px;flex:1;max-width:240px;text-align:right;" type="url" placeholder="https://stage.example.com" value="${escapeHtml(stageLiveUrl)}" />
          </div>
          ${s.stageDefaultUrl ? `<div style="display:flex;justify-content:flex-end;font-size:9px;color:var(--pg-text-muted);"><span>Default:&nbsp;</span><button class="pg-pub-link-btn" data-ext-url="${escapeHtml(s.stageDefaultUrl)}" type="button" style="font-size:9px;opacity:0.85;">${escapeHtml(s.stageDefaultUrl.replace(/^https?:\/\//i, ''))} ↗</button></div>` : `<div style="display:flex;justify-content:flex-end;font-size:9px;color:var(--pg-text-muted);opacity:0.7;">Default URL appears after live cloud fetch or deploy.</div>`}
        </div>
        <div style="display:flex;flex-direction:column;gap:2px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:0;">
            <label for="host-edit-prod-url" class="pg-subtitle" style="font-size:10px;flex-shrink:0;">Production URL</label>
            <input id="host-edit-prod-url" class="pg-input mono" style="height:24px;font-size:10.5px;flex:1;max-width:240px;text-align:right;" type="url" placeholder="https://example.com" value="${escapeHtml(prodLiveUrl)}" />
          </div>
          ${s.prodDefaultUrl ? `<div style="display:flex;justify-content:flex-end;font-size:9px;color:var(--pg-text-muted);"><span>Default:&nbsp;</span><button class="pg-pub-link-btn" data-ext-url="${escapeHtml(s.prodDefaultUrl)}" type="button" style="font-size:9px;opacity:0.85;">${escapeHtml(s.prodDefaultUrl.replace(/^https?:\/\//i, ''))} ↗</button></div>` : `<div style="display:flex;justify-content:flex-end;font-size:9px;color:var(--pg-text-muted);opacity:0.7;">Default URL appears after live cloud fetch or deploy.</div>`}
        </div>
      </div>
      <div class="pg-actions-row" style="flex-wrap:nowrap;justify-content:flex-end;gap:5px;padding-top:6px;border-top:1px solid var(--pg-border);align-items:center;">
        <button id="btn-hosting-edit-export" class="pg-btn" type="button" style="width:28px;height:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;" title="Save &amp; export .pipegravity.json" aria-label="Save and export .pipegravity.json" ${hostingEditBusy ? 'disabled' : ''}>${ICONS.download}</button>
        ${allowMsg ? `<button id="btn-hosting-reconnect" class="pg-btn" type="button" style="width:28px;height:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;" title="Reconnect hosting provider &amp; re-link resources" aria-label="Reconnect hosting provider">${ICONS.plug}</button>` : ''}
        ${hasAnyHostingBinding ? `<button id="btn-hosting-disconnect-req" class="pg-btn" type="button" style="width:28px;height:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;" title="Disconnect hosting from this workspace only" aria-label="Disconnect hosting from this workspace">${ICONS.unlink}</button>` : ''}
        <button id="btn-hosting-edit-save" class="pg-btn primary" type="button" style="width:28px;height:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;" title="${hostingEditBusy ? 'Saving custom URLs…' : 'No changes to save'}" aria-label="Save custom domain URLs" disabled>${ICONS.check}</button>
      </div>
      ${
        confirmHostingDisconnect
          ? `<div class="pg-confirm-box" role="alertdialog" aria-label="Disconnect hosting from this workspace">
               <span>Disconnect hosting from <strong>this workspace only</strong>? This clears only the local workspace binding and cached status. It <strong>never</strong> deletes cloud resources, <strong>never</strong> edits GitHub secrets/workflows, and <strong>never</strong> signs out other projects.</span>
               <div class="pg-actions-row">
                 <button id="btn-hosting-disconnect-confirm" class="pg-btn danger" type="button">Disconnect Workspace</button>
                 <button id="btn-hosting-disconnect-cancel" class="pg-btn" type="button">Cancel</button>
               </div>
             </div>`
          : ''
      }
      </div>
    </div>`;

    // Deduplicate: Staging/Production services & env databases appear ONCE in Hosting Overview.
    // Linked Resources holds strictly extra resources not already shown there.
    const extraResRows: Array<[string, string]> = [];
    if (linkedDbs.length > 0) extraResRows.push(['Database(s)', linkedDbs.join(', ')]);
    if (linkedSites.length > 0) extraResRows.push(['Hosting Site(s)', linkedSites.join(', ')]);
    if (linkedJobsList.length > 0) extraResRows.push(['Jobs / Workers', linkedJobsList.join(', ')]);
    const extraResSummary =
      [
        linkedDbs.length > 0 ? `${linkedDbs.length} db` : '',
        linkedSites.length > 0 ? `${linkedSites.length} site${linkedSites.length === 1 ? '' : 's'}` : '',
        linkedJobsList.length > 0 ? `${linkedJobsList.length} job${linkedJobsList.length === 1 ? '' : 's'}` : '',
      ]
        .filter(Boolean)
        .join(' · ') || 'none';
    const hostingResourcesDetailsHtml =
      extraResRows.length > 0
        ? `<div class="pg-subcard" data-hosting-details="resources">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Linked Resources</strong>
          <span class="pg-badge" style="font-size:9.5px;font-weight:500;">${escapeHtml(extraResSummary)}</span>
        </div>
        <div style="display:grid;grid-template-columns:1fr;gap:3px;font-size:10.5px;">
          ${extraResRows.map(([k, v]) => `<div style="display:flex;justify-content:space-between;gap:8px;min-width:0;"><span class="pg-subtitle" style="font-size:10px;flex-shrink:0;">${escapeHtml(k)}</span><code style="font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;" title="${escapeHtml(v)}">${escapeHtml(v)}</code></div>`).join('')}
        </div>
      </div>`
        : '';

    const hostingAgnosticCardHtml = isRepoAdmin
      ? `<div style="display:flex;flex-direction:column;gap:8px;" data-advanced-settings="hosting" data-hosting-agnostic-workflows="1" data-workflows-detected="${hasExistingDeployWorkflows ? '1' : '0'}">
      ${environmentsReadOnlyCardHtml}
      ${hostingResourcesDetailsHtml}
      ${hostingNotesDetailsHtml}
      ${hostingWorkflowsDetailsHtml}
    </div>`
      : '';

    body.innerHTML = `
      ${hostingAgnosticCardHtml}
    `;

    // Legacy cloud helpers remain off-screen until v0.9.0 removes cloud-integrations.mjs
    void [
      suggestStageAndProdServices,
      confirmDisconnectCloudApp,
      cloudGcloudInstalled,
      cloudServiceTraces,
      renderWifLinkCard,
      isResourcesLoading,
      otherRegionCount,
      scopedDiscoveredCount,
      hasBoundSlot,
      accountOptions,
      showManualProjectInput,
      showCustomRegionInput,
      showGcloudIgnoreHint,
    ];

    body.querySelector('#btn-fix-consistency-chat')?.addEventListener('click', () => {
      const notes = Array.isArray(readiness?.consistencyNotes) ? readiness.consistencyNotes : [];
      if (notes.length === 0) return;
      const base = s.baseBranch || g.defaultBranch || 'main';
      void sendPromptToAgent(
        [
          `Please review and align the following GitHub Actions workflow consistency findings on a new branch off \`${base}\` and open a Draft PR (never push directly to \`${base}\`, never hardcode secrets):`,
          '',
          ...notes.map((n) => `- **${n.label}** (\`${n.file}\`): ${n.detail}`),
          '',
          `Also print any exact \`gh variable set <NAME> --body "<value>"\` commands an Admin should run if moving hardcoded non-secret env values to GitHub Actions Variables.`,
        ].join('\n'),
        'Preparing workflow consistency fixes in chat…',
      );
    });
    body.querySelector('#btn-rescan-gh-hosting')?.addEventListener('click', () => {
      void loadGhHostingReadiness(true);
    });
    body.querySelector('#btn-hosting-reconnect')?.addEventListener('click', () => {
      const prov = effectiveProvider !== 'Not configured' ? effectiveProvider : 'my hosting provider';
      const base = s.baseBranch || g.defaultBranch || 'main';
      void sendPromptToAgent(
        [
          `Reconnect / re-authenticate hosting for **${s.projectName}** (\`${base}\`, provider: **${prov}**) without changing global defaults for my other open workspaces:`,
          readiness?.usesOidc
            ? '- Verify keyless **OIDC / WIF** status and non-secret GitHub Variables first (zero static JSON keys).'
            : '- Guide me through a workspace-scoped login (e.g., `CLOUDSDK_*` env vars, AWS profile, or OIDC/WIF) that never overwrites global defaults for other projects.',
          '- Never print, paste, or log tokens or secret values.',
        ].join('\n'),
        `Asked Antigravity to reconnect ${prov} for this workspace…`,
      );
    });
    body.querySelector('#btn-hosting-edit-toggle')?.addEventListener('click', () => {
      showHostingEditForm = !showHostingEditForm;
      confirmHostingDisconnect = false;
      renderSettingsDrawer();
    });
    body.querySelector('#btn-hosting-edit-cancel')?.addEventListener('click', () => {
      showHostingEditForm = false;
      renderSettingsDrawer();
    });
    const saveHostingEdit = async (exportToRepo: boolean) => {
      if (hostingEditBusy) return;
      const val = (id: string) => String((body.querySelector(`#${id}`) as HTMLInputElement | null)?.value || '').trim();
      const acct = String(boundCloud.gcpAccount || boundCloud.authPrincipal || '').trim();
      const payload = {
        stageUrl: val('host-edit-stage-url'),
        prodUrl: val('host-edit-prod-url'),
        exportToRepo,
        cloud: {
          provider: String(boundCloud.provider || readiness?.provider || '').trim(),
          gcpAccount: acct,
          authPrincipal: acct,
          gcpProjectId: String(boundCloud.gcpProjectId || '').trim(),
          gcpRegion: String(boundCloud.gcpRegion || '').trim(),
          stageService: effectiveStageSvc,
          prodService: effectiveProdSvc,
          linkedDatabases: linkedDbs,
          linkedHostingSites: linkedSites,
          linkedJobs: linkedJobsList,
        },
      };
      hostingEditBusy = true;
      renderSettingsDrawer();
      try {
        const res = await callAppTool('app_save_settings', payload);
        if (res.isError) {
          showToast('Could not save hosting target.');
          return;
        }
        if (res.structuredContent) {
          applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
          ensureSettingsDraft(true);
        }
        showHostingEditForm = false;
        showToast(exportToRepo ? 'Saved hosting target and exported .pipegravity.json.' : 'Saved hosting target for this workspace.');
        void loadGhHostingReadiness(true);
      } finally {
        hostingEditBusy = false;
        renderSettingsDrawer();
      }
    };
    const stageUrlInput = body.querySelector('#host-edit-stage-url') as HTMLInputElement | null;
    const prodUrlInput = body.querySelector('#host-edit-prod-url') as HTMLInputElement | null;
    const hostingSaveBtn = body.querySelector('#btn-hosting-edit-save') as HTMLButtonElement | null;
    if (hostingSaveBtn && (stageUrlInput || prodUrlInput)) {
      const initialStageUrl = String(stageLiveUrl || '').trim();
      const initialProdUrl = String(prodLiveUrl || '').trim();
      const syncSaveDirty = () => {
        const curStage = String(stageUrlInput?.value || '').trim();
        const curProd = String(prodUrlInput?.value || '').trim();
        const dirty = !hostingEditBusy && (curStage !== initialStageUrl || curProd !== initialProdUrl);
        hostingSaveBtn.disabled = !dirty;
        hostingSaveBtn.title = hostingEditBusy
          ? 'Saving custom URLs…'
          : dirty
            ? 'Save custom domain URLs'
            : 'No changes to save';
      };
      stageUrlInput?.addEventListener('input', syncSaveDirty);
      prodUrlInput?.addEventListener('input', syncSaveDirty);
      syncSaveDirty();
    }
    hostingSaveBtn?.addEventListener('click', () => {
      void saveHostingEdit(false);
    });
    body.querySelector('#btn-hosting-edit-export')?.addEventListener('click', () => {
      void saveHostingEdit(true);
    });
    body.querySelector('#btn-hosting-disconnect-req')?.addEventListener('click', () => {
      confirmHostingDisconnect = true;
      showHostingEditForm = false;
      renderSettingsDrawer();
    });
    body.querySelector('#btn-hosting-disconnect-cancel')?.addEventListener('click', () => {
      confirmHostingDisconnect = false;
      renderSettingsDrawer();
    });
    body.querySelector('#btn-hosting-disconnect-confirm')?.addEventListener('click', async () => {
      const res = await callAppTool('app_save_settings', buildWorkspaceDisconnectPatch('cloud'));
      if (res.isError) {
        showToast('Could not disconnect hosting from this workspace.');
        return;
      }
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
      }
      confirmHostingDisconnect = false;
      showHostingEditForm = false;
      ghHostingReadinessCache = null;
      wifLinkStatus = null;
      wifLinkWorkspace = '';
      showToast('Disconnected hosting from this workspace only (cloud resources, GitHub, and other projects untouched).');
      renderSettingsDrawer();
    });
    body.querySelector('#btn-manage-wif-chat')?.addEventListener('click', () => {
      const base = s.baseBranch || g.defaultBranch || 'main';
      const wifPrompt = readiness?.usesOidc
        ? [
            `Audit and manage the existing keyless **OIDC / WIF** setup for **${s.projectName}** (\`${base}\`):`,
            '- Inspect `GCP_WIF_PROVIDER` / `GCP_DEPLOY_SA` (or equivalent OIDC vars) in GitHub Variables and workflows.',
            '- Verify the IAM binding condition uses `attribute.repository` so `environment: staging` and `environment: production` work seamlessly.',
            '- Confirm zero static JSON keys exist. Report status and open any workflow edits as a Draft PR.',
          ].join('\n')
        : [
            `Set up keyless **OIDC / WIF** between GitHub and my cloud host for **${s.projectName}** (\`${base}\`):`,
            '- Detect my cloud host (Google Cloud, AWS, Azure, etc.) or ask once if unclear.',
            '- Create the Workload Identity Pool/Provider & deploy service account using `attribute.repository` (compatible with `environment: staging` and `environment: production`).',
            '- Store only non-secret identifiers in GitHub Variables (`GCP_WIF_PROVIDER`, `GCP_DEPLOY_SA`, `GCP_PROJECT_ID`, `GCP_REGION`). Zero static JSON keys.',
            '- Wire auth into the deploy workflows on a new branch as a Draft PR.',
          ].join('\n');
      void sendPromptToAgent(
        wifPrompt,
        readiness?.usesOidc ? 'Asked Antigravity to audit/manage WIF…' : 'Asked Antigravity to set up keyless WIF…',
      );
    });
    body.querySelector('#btn-send-agnostic-wf-prompt')?.addEventListener('click', () => {
      void sendPromptToAgent(
        buildHostingAgnosticPrompt(),
        hasExistingDeployWorkflows
          ? 'Asked Antigravity to audit and manage the GitHub hosting connection…'
          : 'Asked Antigravity to scaffold the 4 hosting-agnostic deployment workflows…',
      );
    });
    body.querySelector('#btn-copy-agnostic-wf-prompt')?.addEventListener('click', async () => {
      const text = buildHostingAgnosticPrompt();
      try {
        await navigator.clipboard.writeText(text);
        showToast(
          hasExistingDeployWorkflows
            ? 'Copied hosting connection management prompt.'
            : 'Copied hosting-agnostic 4-workflow prompt.',
        );
      } catch {
        showToast(
          hasExistingDeployWorkflows
            ? 'Could not copy automatically — use "Manage Hosting Connection in Chat".'
            : 'Could not copy automatically — use "Build Workflows in Chat".',
        );
      }
    });
    body.querySelectorAll('[data-hosting-provider]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextProv = (btn as HTMLElement).dataset.hostingProvider as
          | 'firebase'
          | 'cloudrun'
          | 'custom';
        if (nextProv) {
          selectedHostingProvider = nextProv;
          renderSettingsDrawer();
        }
      });
    });

    document.getElementById('btn-wif-recheck')?.addEventListener('click', () => {
      void loadWifLinkStatus(true);
    });
    document.getElementById('btn-wif-open-preview')?.addEventListener('click', () => {
      wifShowPreview = true;
      wifConfirmedPreview = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-wif-close-preview')?.addEventListener('click', () => {
      wifShowPreview = false;
      wifConfirmedPreview = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-wif-confirm-preview')?.addEventListener('click', async () => {
      const pv = wifLinkStatus?.preview;
      if (!pv?.ok) return;
      wifConfirmedPreview = true;
      const summary = pv.items.map((l) => `- ${l}`).join('\n');
      void copyTextToClipboard(summary, 'Copied keyless WIF setup plan.');
      if (allowMsg) {
        void sendPromptToAgent(
          `Set up keyless GitHub Actions -> Google Cloud WIF for ${pv.repoSlug || 'this repository'} (project: ${pv.projectId || 'current'}, region: ${pv.region || 'default'}). Enforce strict OIDC condition \`${pv.oidcCondition}\`, least-privilege roles (no roles/owner, no roles/editor, zero JSON keys), and set only non-secret GitHub Actions variables (${pv.variables.join(', ')}). Never read or ask for secret values in chat.`,
          'Sent keyless WIF setup request to chat.',
        );
      }
      renderSettingsDrawer();
    });
    document.getElementById('btn-wif-disconnect')?.addEventListener('click', async () => {
      const res = await callAppTool('app_save_settings', buildWorkspaceDisconnectPatch('cloud'));
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
      }
      wifLinkStatus = null;
      wifLinkWorkspace = '';
      wifShowPreview = false;
      wifConfirmedPreview = false;
      renderSettingsDrawer();
      showToast('Disconnected Google Cloud from this workspace (global gh/gcloud unchanged).');
    });

    document.getElementById('set-wf-stage')?.addEventListener('change', async (ev) => {
      const file = (ev.currentTarget as HTMLInputElement).value.trim();
      const res = await callAppTool('app_save_settings', { workflows: { stage: { file } } });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      showToast(file ? `Staging workflow set to ${file}.` : 'Cleared Staging workflow.');
    });
    document.getElementById('btn-trace-cloud-services')?.addEventListener('click', async () => {
      if (cloudTraceLoading) return;
      const targets = [cloudConn.stageService, cloudConn.prodService].filter(Boolean);
      if (targets.length === 0) return;
      cloudTraceLoading = true;
      renderSettingsDrawer();
      try {
        const next: Record<string, ServiceTraceInfo> = {};
        for (const svc of targets) {
          const res = await callAppTool('app_trace_cloudrun_service', {
            service: svc,
            projectId: cloudConn.projectId,
            region: cloudConn.region,
          });
          const data = res.structuredContent as (ServiceTraceInfo & { ok?: boolean; reauthRequired?: boolean; error?: string }) | undefined;
          if (data?.ok && data.service) {
            next[data.service] = data;
          } else if (data?.reauthRequired) {
            showToast('Google Cloud session expired — click Disconnect and Re-auth.');
            break;
          }
        }
        cloudServiceTraces = next;
        if (Object.keys(next).length > 0) {
          showToast(`Traced ${Object.keys(next).length} Cloud Run service(s).`);
        }
      } finally {
        cloudTraceLoading = false;
        renderSettingsDrawer();
      }
    });

    document.getElementById('btn-link-suggested-pair')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      const stageService = btn.dataset.sugStage || '';
      const stageUrl = btn.dataset.sugStageUrl || '';
      const prodService = btn.dataset.sugProd || '';
      const prodUrl = btn.dataset.sugProdUrl || '';
      if (!stageService || !prodService) return;
      cloudServiceTraces = {};
      const res = await callAppTool('app_save_settings', {
        stageUrl,
        prodUrl,
        cloud: { stageService, prodService },
      });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
      }
      renderSettingsDrawer();
      showToast(`Linked Staging (${stageService}) & Production (${prodService}).`);
    });

    document.getElementById('btn-cloud-readonly-disconnect')?.addEventListener('click', async () => {
      cloudServiceTraces = {};
      const res = await callAppTool('app_save_settings', buildWorkspaceDisconnectPatch('cloud'));
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        ensureSettingsDraft(true);
      }
      renderSettingsDrawer();
      showToast('Disconnected Google Cloud from this workspace (global gcloud unchanged).');
    });
    document.getElementById('set-wf-prod')?.addEventListener('change', async (ev) => {
      const file = (ev.currentTarget as HTMLInputElement).value.trim();
      const res = await callAppTool('app_save_settings', { workflows: { prod: { file, requireConfirm: true } } });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      showToast(file ? `Production workflow set to ${file}.` : 'Cleared Production workflow.');
    });
    document.getElementById('btn-create-gcloudignore')?.addEventListener('click', async () => {
      const res = await callAppTool('app_create_gcloudignore');
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        showToast('Created .gcloudignore!');
      }
    });
    document.getElementById('btn-hosting-open-publish')?.addEventListener('click', () => {
      openDrawer(null);
      setPublishPopoverOpen(true);
    });

    body.querySelectorAll('[data-copy-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const u = (btn as HTMLElement).dataset.copyUrl || '';
        if (u) void copyTextToClipboard(u, 'Copied website URL.');
      });
    });

    body.querySelectorAll('[data-ext-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const u = (btn as HTMLElement).dataset.extUrl || '';
        if (u) void openUrlOrPane(u);
      });
    });

    body.querySelectorAll('[data-req-unbind-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = (btn as HTMLElement).dataset.reqUnbindUrl === 'prod' ? 'prod' : 'stage';
        confirmUnbindUrlTarget = target;
        pendingCloudBind = null;
        renderSettingsDrawer();
      });
    });
    document.getElementById('btn-confirm-unbind-url')?.addEventListener('click', () => {
      if (confirmUnbindUrlTarget) {
        void unbindCloudUrl(confirmUnbindUrlTarget);
      }
    });
    document.getElementById('btn-cancel-unbind-url')?.addEventListener('click', () => {
      confirmUnbindUrlTarget = '';
      renderSettingsDrawer();
    });

    const acctSel = document.getElementById('set-gcp-account') as HTMLSelectElement | null;
    acctSel?.addEventListener('change', () => {
      const prevAccount = draft.gcpAccount.trim();
      const nextAccount = acctSel.value.trim();
      confirmRevokeCloudAccount = '';
      confirmDisconnectCloudApp = false;
      pendingCloudBind = null;
      confirmUnbindUrlTarget = '';
      cloudReauthRequired = false;
      leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
      cloudResourcesError = '';

      if (!nextAccount) {
        // Selecting empty clears account + project cleanly for this workspace only
        draft.gcpAccount = '';
        draft.gcpProjectId = '';
        showManualGcpProject = false;
        showCreateGcpProject = false;
        void saveCloudIdentityOnly('', '', draft.gcpRegion);
        return;
      }

      draft.gcpAccount = nextAccount;
      if (prevAccount && prevAccount !== nextAccount) {
        // Never leak the previous account's GCP project into a different Google account
        const knownForNext = cloudProjectsByAccount[nextAccount] || [];
        const stillOwned = Boolean(
          draft.gcpProjectId && knownForNext.some((p) => p.projectId === draft.gcpProjectId),
        );
        if (!stillOwned) {
          draft.gcpProjectId = '';
        }
        showManualGcpProject = false;
        showCreateGcpProject = false;
      }
      void saveCloudIdentityOnly(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion);
      void loadCloudProjects(draft.gcpAccount, false);
    });
    const projSel = document.getElementById('set-gcp-project-select') as HTMLSelectElement | null;
    const projInp = document.getElementById('set-gcp-project') as HTMLInputElement | null;
    projSel?.addEventListener('change', () => {
      if (projSel.value === '__manual__') {
        showManualGcpProject = true;
        renderSettingsDrawer();
        (document.getElementById('set-gcp-project') as HTMLInputElement | null)?.focus();
        return;
      }
      showManualGcpProject = false;
      draft.gcpProjectId = projSel.value.trim();
      cloudResourcesError = '';
      void saveCloudIdentityOnly(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion);
      if (draft.gcpAccount && draft.gcpProjectId) {
        void loadCloudResources(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion, false);
      }
    });
    projInp?.addEventListener('input', () => {
      draft.gcpProjectId = projInp.value.trim();
    });
    const regSel = document.getElementById('set-gcp-region-select') as HTMLSelectElement | null;
    const regInp = document.getElementById('set-gcp-region') as HTMLInputElement | null;
    regSel?.addEventListener('change', () => {
      if (regSel.value === '__custom__') {
        showCustomGcpRegion = true;
        renderSettingsDrawer();
        (document.getElementById('set-gcp-region') as HTMLInputElement | null)?.focus();
        return;
      }
      showCustomGcpRegion = false;
      showAllCloudRegions = false;
      draft.gcpRegion = regSel.value.trim();
      void saveCloudIdentityOnly(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion);
    });
    regInp?.addEventListener('input', () => {
      draft.gcpRegion = regInp.value.trim();
    });

    document.getElementById('btn-cloud-login')?.addEventListener('click', () => {
      const targetReauth = cloudReauthRequired ? draft.gcpAccount : '';
      void triggerCloudLogin(targetReauth);
    });
    document.getElementById('btn-cloud-copy-auth-url')?.addEventListener('click', () => {
      if (cloudLoginAuthUrl) {
        void copyTextToClipboard(
          cloudLoginAuthUrl,
          'Copied sign-in link — paste it into an Incognito or clean browser window!',
        );
      }
    });
    document.getElementById('btn-cloud-cancel-login')?.addEventListener('click', () => {
      void cancelCloudLogin();
    });
    document.getElementById('btn-cloud-req-disconnect')?.addEventListener('click', () => {
      if (draft.gcpAccount) {
        confirmDisconnectCloudApp = true;
        confirmRevokeCloudAccount = '';
        renderSettingsDrawer();
      }
    });
    const chkClearUrls = document.getElementById(
      'chk-disconnect-clear-urls',
    ) as HTMLInputElement | null;
    chkClearUrls?.addEventListener('change', () => {
      disconnectAlsoClearUrls = chkClearUrls.checked;
    });
    document.getElementById('btn-cloud-confirm-disconnect')?.addEventListener('click', () => {
      void disconnectCloudFromWorkspace(disconnectAlsoClearUrls);
    });
    document.getElementById('btn-cloud-cancel-disconnect')?.addEventListener('click', () => {
      confirmDisconnectCloudApp = false;
      disconnectAlsoClearUrls = false;
      renderSettingsDrawer();
    });
    document.getElementById('btn-cloud-req-revoke')?.addEventListener('click', () => {
      if (draft.gcpAccount) {
        confirmRevokeCloudAccount = draft.gcpAccount;
        confirmDisconnectCloudApp = false;
        renderSettingsDrawer();
      }
    });
    document.getElementById('btn-cloud-switch-to-disconnect')?.addEventListener('click', () => {
      confirmRevokeCloudAccount = '';
      confirmDisconnectCloudApp = true;
      renderSettingsDrawer();
    });
    document.getElementById('btn-cloud-cancel-revoke')?.addEventListener('click', () => {
      confirmRevokeCloudAccount = '';
      renderSettingsDrawer();
    });
    document.getElementById('btn-cloud-confirm-revoke')?.addEventListener('click', () => {
      if (confirmRevokeCloudAccount) {
        void revokeCloudAccount(confirmRevokeCloudAccount);
      }
    });
    document.getElementById('btn-cloud-refresh-accounts')?.addEventListener('click', () => {
      void loadCloudAccounts(true);
    });
    document.getElementById('btn-cloud-refresh-projects')?.addEventListener('click', () => {
      if (draft.gcpAccount) void loadCloudProjects(draft.gcpAccount, true);
    });
    document.getElementById('btn-toggle-create-gcp-project')?.addEventListener('click', () => {
      showCreateGcpProject = !showCreateGcpProject;
      if (showCreateGcpProject && !newGcpProjectIdDraft) {
        newGcpProjectIdDraft = suggestGcpProjectId(s.projectName);
      }
      renderSettingsDrawer();
    });
    const newProjIdInp = document.getElementById('set-new-gcp-project-id') as HTMLInputElement | null;
    newProjIdInp?.addEventListener('input', () => {
      newGcpProjectIdDraft = newProjIdInp.value;
    });
    document.getElementById('btn-create-gcp-project')?.addEventListener('click', () => {
      const targetId = (newProjIdInp?.value || newGcpProjectIdDraft || '').trim();
      const targetAcct = (acctSel?.value || draft.gcpAccount || '').trim();
      void createCloudProjectAndSave(targetAcct, targetId, s.projectName);
    });
    document.getElementById('btn-ask-create-gcp-project')?.addEventListener('click', () => {
      const targetAcct = (acctSel?.value || draft.gcpAccount || '').trim();
      const targetReg = (regInp?.value || draft.gcpRegion || '').trim();
      void sendPromptToAgent(
        `Please create a new Google Cloud project for \`${snapshot?.workspace || ''}\` under \`--account=${targetAcct}\`${targetReg ? ` (region \`${targetReg}\`)` : ''} without mutating global \`gcloud config\`, and save \`cloud: { gcpAccount, gcpProjectId, gcpRegion }\` into PipeGravity via \`configure_pipegravity\`.`,
        'Asked agent to create a new GCP project.',
      );
    });
    document.getElementById('btn-open-gcp-console')?.addEventListener('click', () => {
      void openUrlOrPane('https://console.cloud.google.com/projectcreate');
    });
    document.getElementById('btn-save-cloud-identity')?.addEventListener('click', () => {
      const projVal = (projInp?.value ?? draft.gcpProjectId ?? '').trim();
      draft.gcpProjectId = projVal;
      cloudResourcesError = '';
      void saveCloudIdentityOnly(draft.gcpAccount, projVal, draft.gcpRegion);
      if (draft.gcpAccount && projVal) {
        void loadCloudResources(draft.gcpAccount, projVal, draft.gcpRegion, false);
      }
    });
    document.getElementById('btn-cloud-skip-service-link')?.addEventListener('click', () => {
      cloudSkipServiceLink = true;
      renderSettingsDrawer();
      showToast('Google Cloud connected without linked services.');
    });
    document.getElementById('btn-cloud-refresh-resources')?.addEventListener('click', () => {
      if (draft.gcpAccount && draft.gcpProjectId) {
        void loadCloudResources(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion, true);
      }
    });
    document.getElementById('btn-cloud-resources-reauth')?.addEventListener('click', () => {
      void triggerCloudLogin(draft.gcpAccount);
    });
    document.getElementById('btn-cloud-toggle-all-regions')?.addEventListener('click', () => {
      showAllCloudRegions = !showAllCloudRegions;
      renderSettingsDrawer();
    });
    body.querySelectorAll('[data-toggle-linked-kind]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const el = btn as HTMLElement;
        const kind = el.dataset.toggleLinkedKind as 'linkedJobs' | 'linkedDatabases' | 'linkedHostingSites';
        const resId = (el.dataset.toggleLinkedId || '').trim();
        if (!kind || !resId || !snapshot) return;
        const current = new Set(snapshot.stack.cloud?.[kind] || []);
        const wasLinked = current.has(resId);
        if (wasLinked) current.delete(resId);
        else current.add(resId);
        const res = await callAppTool('app_save_settings', {
          cloud: { [kind]: Array.from(current) },
        });
        if (res.structuredContent) {
          applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
          showToast(wasLinked ? `Unlinked ${resId} (live cloud resource untouched).` : `Linked ${resId} to this app.`);
        }
      });
    });

    body.querySelectorAll('[data-bind-cloud-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const el = btn as HTMLElement;
        const target = el.dataset.bindCloudTarget === 'prod' ? 'prod' : 'stage';
        const url = normalizeCloudUrl(el.dataset.bindCloudUrl || '');
        const region = el.dataset.bindCloudRegion || '';
        const serviceName = (el.dataset.bindCloudService || '').trim();
        const isAlreadyBound = el.dataset.bindCloudIsBound === '1';
        const isOppositeBound = el.dataset.bindCloudOppositeBound === '1';
        if (!url && !serviceName) return;

        const currentTargetUrl = normalizeCloudUrl(
          target === 'prod' ? draft.prodUrl : draft.stageUrl,
        );
        const oppositeTargetUrl = normalizeCloudUrl(
          target === 'prod' ? draft.stageUrl : draft.prodUrl,
        );

        // Clicking an already-linked slot unlinks it safely (live service untouched)
        if (isAlreadyBound) {
          if (target === 'prod') {
            confirmUnbindUrlTarget = 'prod';
            pendingCloudBind = null;
            renderSettingsDrawer();
          } else {
            void unbindCloudUrl('stage');
          }
          return;
        }

        // Guard 1: Prevent accidental duplicate Staging === Production
        if (isOppositeBound || (oppositeTargetUrl && oppositeTargetUrl === url)) {
          pendingCloudBind = {
            target,
            url,
            region,
            serviceName,
            reason: 'duplicate',
            existingUrl: oppositeTargetUrl || url,
          };
          confirmUnbindUrlTarget = '';
          renderSettingsDrawer();
          return;
        }

        // Guard 2: Confirm before overwriting a different existing URL (and offer keep-custom-domain for Cloud Run services)
        if (currentTargetUrl && currentTargetUrl !== url) {
          pendingCloudBind = {
            target,
            url,
            region,
            serviceName,
            reason: 'replace',
            existingUrl: currentTargetUrl,
          };
          confirmUnbindUrlTarget = '';
          renderSettingsDrawer();
          return;
        }

        void bindDiscoveredCloudResource(target, url, region, { serviceName });
      });
    });
    document.getElementById('btn-cloud-bind-keep-url')?.addEventListener('click', () => {
      if (pendingCloudBind) {
        const { target, url, region, serviceName } = pendingCloudBind;
        void bindDiscoveredCloudResource(target, url, region, {
          serviceName,
          keepExistingUrl: true,
        });
      }
    });
    document.getElementById('btn-cloud-bind-move')?.addEventListener('click', () => {
      if (pendingCloudBind) {
        const { target, url, region, serviceName } = pendingCloudBind;
        void bindDiscoveredCloudResource(target, url, region, {
          serviceName,
          clearOpposite: true,
        });
      }
    });
    document.getElementById('btn-cloud-bind-both')?.addEventListener('click', () => {
      if (pendingCloudBind) {
        const { target, url, region, serviceName } = pendingCloudBind;
        void bindDiscoveredCloudResource(target, url, region, { serviceName });
      }
    });
    document.getElementById('btn-cloud-bind-confirm')?.addEventListener('click', () => {
      if (pendingCloudBind) {
        const { target, url, region, serviceName } = pendingCloudBind;
        void bindDiscoveredCloudResource(target, url, region, { serviceName });
      }
    });
    document.getElementById('btn-cloud-bind-cancel')?.addEventListener('click', () => {
      pendingCloudBind = null;
      renderSettingsDrawer();
    });
    document.getElementById('btn-save-cloud-region')?.addEventListener('click', () => {
      const regVal = (regInp?.value ?? draft.gcpRegion ?? '').trim();
      draft.gcpRegion = regVal;
      void saveCloudIdentityOnly(draft.gcpAccount, draft.gcpProjectId, regVal);
    });

    document.getElementById('btn-setup-firebase')?.addEventListener('click', () => {
      captureCurrentSettingsInputs();
      void sendPromptToAgent(
        buildCloudSetupPrompt('firebase'),
        'Asked agent to set up Firebase Hosting.',
      );
    });
    document.getElementById('btn-setup-cloudrun')?.addEventListener('click', () => {
      captureCurrentSettingsInputs();
      void sendPromptToAgent(
        buildCloudSetupPrompt('cloudrun'),
        'Asked agent to set up Google Cloud Run.',
      );
    });

    document.getElementById('btn-save-app-name')?.addEventListener('click', () => void saveSettings(false));
    document.getElementById('btn-save-settings')?.addEventListener('click', () => void saveSettings(false));
    document.getElementById('btn-export-config')?.addEventListener('click', () => void saveSettings(true));
    return;
  }

  /* ---------------- SCOPE 5: HELP (Compact Updates, Quick Guide & PipeGravity Plugin Feedback) ---------------- */
  const diagCount = snapshot.diagnostics?.totalCount || 0;
  const staleDiagCount = snapshot.diagnostics?.staleCount || 0;
  const totalStoredDiagCount = diagCount + staleDiagCount;
  const upd = pluginUpdateInfo || snapshot.updateInfo || null;
  if ((!upd || !upd.checked) && !updateCheckInFlight) {
    updateCheckInFlight = true;
    void callAppTool('app_check_update', { force: false })
      .then((res) => {
        const data = res.structuredContent as { updateInfo?: PipeGravitySnapshot['updateInfo'] } | undefined;
        if (data?.updateInfo) {
          pluginUpdateInfo = data.updateInfo;
          if (snapshot) snapshot.updateInfo = data.updateInfo;
        }
      })
      .catch(() => {})
      .finally(() => {
        updateCheckInFlight = false;
        if (activeDrawer === 'settings' && settingsScope === 'help') {
          renderSettingsDrawer();
        }
      });
  }
  const hasUpdate = Boolean(upd?.updateAvailable);
  const pluginDiagEntries = (snapshot.diagnostics?.entries || []).filter(
    (e) =>
      e.category === 'ui_error' ||
      e.category === 'server_error' ||
      e.category === 'proxy_error',
  );

  body.innerHTML = `
    <div class="pg-subcard">
      <div class="pg-card-head">
        <div style="display:flex;align-items:center;gap:7px;">
          <span class="pg-logo-dot" style="width:12px;height:12px;"></span>
          <strong style="font-size:13px;">PipeGravity</strong>
          <span class="pg-badge">v0.5.0</span>
        </div>
        <div class="pg-actions-row">
          <span class="pg-badge ${hasUpdate ? 'warning' : upd?.checked && upd.ok ? 'success' : ''}">
            ${
              updateCheckInFlight
                ? 'Checking…'
                : hasUpdate
                  ? `v${escapeHtml(upd?.latestVersion || '')} ready`
                  : upd?.checked && upd.ok
                    ? '✓ Up to date'
                    : 'Apache-2.0'
            }
          </span>
          <button id="btn-check-update" class="pg-header-icon-btn" style="width:24px;height:24px;" ${updateCheckInFlight || pluginUpdateInFlight ? 'disabled' : ''} type="button" title="Check for PipeGravity updates">${ICONS.reload}</button>
        </div>
      </div>
      ${
        hasUpdate
          ? `<div class="pg-actions-row">
               <button id="btn-update-plugin" class="pg-btn primary" ${pluginUpdateInFlight ? 'disabled' : ''} type="button">
                 ${pluginUpdateInFlight ? 'Updating…' : `Update to v${escapeHtml(upd?.latestVersion || '')}`}
               </button>
               ${
                 upd?.releaseUrl
                   ? `<button class="pg-file-chip" data-ext-url="${escapeHtml(upd.releaseUrl)}" type="button"><span>Release Notes ↗</span></button>`
                   : ''
               }
             </div>`
          : ''
      }
      <div class="pg-guide-list">
        <div class="pg-guide-row"><strong>🎯 Select</strong><span>Click any element in Live Preview to edit it in chat.</span></div>
        <div class="pg-guide-row"><strong>↺ History</strong><span>Save versions anytime and restore in 1 click.</span></div>
        <div class="pg-guide-row"><strong>● Publish</strong><span>Preview first, then back up to GitHub or publish live.</span></div>
      </div>
      <div class="pg-subtitle" style="font-size:11px;border-top:1px solid var(--pg-border);padding-top:6px;">
        100% local (<code>127.0.0.1</code>) · Zero secret reads · Open-source <strong>Apache-2.0</strong>
      </div>
    </div>

    <div class="pg-subcard">
      <div class="pg-card-head">
        <strong style="font-size:12.5px;">PipeGravity Plugin Feedback</strong>
        ${
          g.ghAuthenticated
            ? `<span class="pg-badge success">@${escapeHtml(s.githubAccount || g.ghLogin || 'GitHub')}</span>`
            : `<span class="pg-badge">GitHub Guest</span>`
        }
      </div>

      ${
        pluginDiagEntries.length > 0
          ? `
        <div class="pg-pub-blocker" style="gap:6px;padding:8px 10px;">
          <div class="pg-pub-stage-head">
            <span class="pg-pub-stage-title" style="color:var(--pg-danger);font-size:11.5px;">${ICONS.alert}<span>Captured Plugin Error(s)</span></span>
          </div>
          ${pluginDiagEntries
            .slice(0, 2)
            .map(
              (entry, idx) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <span class="pg-subtitle" style="font-family:var(--pg-mono);font-size:10.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;" title="${escapeHtml(entry.message)}">${escapeHtml(entry.message)}</span>
              <button class="pg-btn primary" style="height:24px;padding:0 8px;font-size:11px;flex-shrink:0;" data-diag-fix-pr="${idx}" type="button">${ICONS.sparkles} ${g.ghAuthenticated ? 'Fix &amp; PR' : 'Fix Locally'}</button>
            </div>`,
            )
            .join('')}
        </div>`
          : ''
      }

      <div class="pg-choice-pills cols-3" role="group" aria-label="Feedback type">
        <button class="pg-choice-pill ${feedbackKindDraft === 'discussion' ? 'active' : ''}" data-fb-kind="discussion" type="button">${ICONS.message}<span>Ask</span></button>
        <button class="pg-choice-pill ${feedbackKindDraft === 'feature' ? 'active' : ''}" data-fb-kind="feature" type="button">${ICONS.sparkles}<span>Idea</span></button>
        <button class="pg-choice-pill ${feedbackKindDraft === 'bug' || feedbackKindDraft === 'pr' ? 'active' : ''}" data-fb-kind="bug" type="button">${ICONS.alert}<span>Bug</span></button>
      </div>

      <textarea id="evolve-prompt-input" class="pg-textarea" placeholder="${
        feedbackKindDraft === 'discussion'
          ? 'Ask a question on PipeGravity GitHub Discussions…'
          : feedbackKindDraft === 'bug'
            ? 'Describe a PipeGravity plugin bug to fix locally or report on GitHub…'
            : feedbackKindDraft === 'pr'
              ? 'Describe a reusable PipeGravity plugin improvement to build as a Draft PR…'
              : 'What feature would make PipeGravity easier for you?'
      }">${escapeHtml(evolvePromptDraft)}</textarea>

      <div class="pg-actions-row">
        ${
          feedbackKindDraft === 'discussion'
            ? `<button id="btn-open-discussion-draft" class="pg-btn primary" type="button">${ICONS.github} Ask on GitHub ↗</button>`
            : feedbackKindDraft === 'pr'
              ? `${
                  allowMsg
                    ? `<button id="btn-evolve-source-pr" class="pg-btn primary" type="button">${ICONS.sparkles} ${g.ghAuthenticated ? 'Fix Locally &amp; Open Draft PR' : 'Fix Locally'}</button>`
                    : `<button id="btn-copy-pr-prompt" class="pg-btn primary" type="button">${ICONS.copy} Copy PR Prompt</button>`
                }
                 ${
                   !g.ghAuthenticated && allowMsg
                     ? `<button id="btn-about-gh-signin" class="pg-btn" type="button">${ICONS.github} Sign In for PRs</button>`
                     : `<button class="pg-btn" data-ext-url="${escapeHtml(`${repoUrl}/compare`)}" type="button">${ICONS.github} Compare ↗</button>`
                 }`
              : feedbackKindDraft === 'bug'
                ? `${
                    allowMsg
                      ? `<button id="btn-evolve-source-pr" class="pg-btn primary" type="button">${ICONS.sparkles} ${g.ghAuthenticated ? 'Fix Locally &amp; Open PR' : 'Fix Locally'}</button>`
                      : `<button id="btn-copy-pr-prompt" class="pg-btn primary" type="button">${ICONS.copy} Copy Fix Prompt</button>`
                  }
                   <button id="btn-preview-proposal" class="pg-btn" type="button">${ICONS.github} Open Issue ↗</button>
                   ${
                     !g.ghAuthenticated && allowMsg
                       ? `<button id="btn-about-gh-signin" class="pg-btn" type="button">Sign In to GitHub</button>`
                       : ''
                   }`
                : `<button id="btn-preview-proposal" class="pg-btn primary" type="button">${ICONS.github} Preview &amp; Open Issue</button>`
        }
      </div>

      ${
        proposalPreviewCache
          ? `
        <div class="pg-details" role="region" aria-label="Sanitized GitHub Issue Preview" style="display:flex;flex-direction:column;gap:8px;">
          <div class="pg-card-head">
            <span style="font-weight:600;font-size:12px;">Sanitized Issue Preview (Zero Secrets)</span>
            <div class="pg-actions-row" style="gap:4px;">
              <span class="pg-badge">${feedbackKindDraft === 'bug' ? 'bug' : 'enhancement'}</span>
              <span class="pg-badge">triage</span>
            </div>
          </div>
          <pre class="pg-error-stack" style="max-height:130px;">${escapeHtml(`# ${proposalPreviewCache.title}\n\n${proposalPreviewCache.body}`)}</pre>
          <div class="pg-actions-row">
            <button id="btn-confirm-upstream-issue" class="pg-btn primary" type="button">${ICONS.github} Submit Issue ↗</button>
            <button id="btn-copy-proposal" class="pg-btn" type="button">${ICONS.copy} Copy Sanitized Report</button>
            <button id="btn-close-proposal" class="pg-btn" type="button">Cancel</button>
          </div>
        </div>`
          : ''
      }
    </div>

    <details class="pg-details" ${feedbackKindDraft === 'pr' ? 'open' : ''}>
      <summary>Contributor &amp; Diagnostics (Advanced)</summary>
      <div style="display:flex;flex-direction:column;gap:10px;">
        <div class="pg-switch-row">
          <div>
            <strong style="font-size:12px;">Auto-Report Plugin Crashes</strong>
            <div class="pg-subtitle">
              ${
                g.ghAuthenticated
                  ? 'Opt-in (OFF by default): auto-files deduplicated crash issues to GitHub.'
                  : 'Opt-in (OFF by default): sign in to GitHub CLI (gh) to enable.'
              }
            </div>
          </div>
          <input id="toggle-auto-report-crashes" class="pg-toggle-input" type="checkbox" ${snapshot.autoReportCrashes ? 'checked' : ''} ${!g.ghAuthenticated ? 'disabled' : ''} aria-label="Auto-Report Plugin Crashes to GitHub" />
        </div>
        <div class="pg-actions-row">
          <button class="pg-btn" data-fb-kind="pr" type="button">${ICONS.branch} Contribute Plugin PR</button>
          ${
            totalStoredDiagCount > 0
              ? `<button id="btn-clear-diagnostics" class="pg-btn" type="button">${
                  diagCount === 0 && staleDiagCount > 0
                    ? `Clear Old Logs (${staleDiagCount})`
                    : `Clear Diagnostics (${totalStoredDiagCount})`
                }</button>`
              : `<span class="pg-subtitle" style="font-size:11px;">0 local plugin errors</span>`
          }
        </div>
        <div class="pg-actions-row">
          <button class="pg-file-chip" data-ext-url="${escapeHtml(repoUrl)}" type="button">${ICONS.github}<span>GitHub ↗</span></button>
          <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/releases`)}" type="button"><span>Releases ↗</span></button>
          <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/blob/main/LICENSE`)}" type="button"><span>LICENSE ↗</span></button>
          <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/security/advisories/new`)}" type="button">${ICONS.shield}<span>Security ↗</span></button>
        </div>
      </div>
    </details>
  `;

  document.getElementById('btn-check-update')?.addEventListener('click', async () => {
    if (updateCheckInFlight) return;
    updateCheckInFlight = true;
    renderSettingsDrawer();
    try {
      const res = await callAppTool('app_check_update', { force: true });
      const data = res.structuredContent as { updateInfo?: PipeGravitySnapshot['updateInfo'] } | undefined;
      if (data?.updateInfo) {
        pluginUpdateInfo = data.updateInfo;
        if (snapshot) snapshot.updateInfo = data.updateInfo;
        showToast(
          data.updateInfo.ok
            ? data.updateInfo.updateAvailable
              ? `Update v${data.updateInfo.latestVersion} available!`
              : `PipeGravity v${data.updateInfo.currentVersion} is up to date.`
            : data.updateInfo.error || 'Could not check for updates.',
        );
      }
    } finally {
      updateCheckInFlight = false;
      if (activeDrawer === 'settings' && settingsScope === 'help') renderSettingsDrawer();
    }
  });

  document.getElementById('btn-update-plugin')?.addEventListener('click', async () => {
    if (pluginUpdateInFlight) return;
    pluginUpdateInFlight = true;
    renderSettingsDrawer();
    try {
      const res = await callAppTool('app_update_plugin');
      const data = res.structuredContent as
        | {
            updateResult?: { ok: boolean; updated?: boolean; message?: string; error?: string };
            updateInfo?: PipeGravitySnapshot['updateInfo'];
          }
        | undefined;
      if (data?.updateInfo) {
        pluginUpdateInfo = data.updateInfo;
        if (snapshot) snapshot.updateInfo = data.updateInfo;
      }
      showToast(
        data?.updateResult?.ok
          ? data.updateResult.message || 'Updated PipeGravity!'
          : data?.updateResult?.error || 'Plugin update failed.',
      );
    } finally {
      pluginUpdateInFlight = false;
      if (activeDrawer === 'settings' && settingsScope === 'help') renderSettingsDrawer();
    }
  });

  body.querySelectorAll('[data-ext-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = (btn as HTMLElement).dataset.extUrl || '';
      if (u) void openUrlOrPane(u);
    });
  });

  body.querySelectorAll('[data-fb-kind]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = (btn as HTMLElement).dataset.fbKind as FeedbackKind;
      if (k) {
        feedbackKindDraft = k;
        proposalPreviewCache = null;
        renderSettingsDrawer();
      }
    });
  });

  const evolveInp = document.getElementById('evolve-prompt-input') as HTMLTextAreaElement | null;
  evolveInp?.addEventListener('input', () => {
    evolvePromptDraft = evolveInp.value;
  });

  const effectiveIssueKind: 'feature' | 'bug' = feedbackKindDraft === 'bug' ? 'bug' : 'feature';

  document.getElementById('btn-about-gh-signin')?.addEventListener('click', () => {
    void sendPromptToAgent(
      'Please help me sign in to GitHub CLI (`gh auth login`) so I can open Pull Requests directly from PipeGravity.',
      'Asked agent to help sign in to GitHub.',
    );
  });

  document.getElementById('btn-open-discussion-draft')?.addEventListener('click', () => {
    const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
    if (!idea) {
      void openUrlOrPane(`${repoUrl}/discussions`);
      return;
    }
    const titleLine = idea.split(/\r?\n/)[0].slice(0, 90);
    const discUrl = `${repoUrl}/discussions/new?category=general&title=${encodeURIComponent(titleLine)}&body=${encodeURIComponent(idea.slice(0, 3500))}`;
    void openUrlOrPane(discUrl);
  });

  const autoReportToggle = document.getElementById('toggle-auto-report-crashes') as HTMLInputElement | null;
  autoReportToggle?.addEventListener('change', async () => {
    const enabled = Boolean(autoReportToggle.checked);
    const res = await callAppTool('app_save_settings', { autoReportCrashes: enabled });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    showToast(
      enabled
        ? 'Opt-in crash auto-reporting enabled (fingerprint-deduplicated).'
        : 'Crash auto-reporting turned off.',
    );
  });

  body.querySelectorAll('[data-diag-fix-pr]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number((btn as HTMLElement).dataset.diagFixPr || '0');
      const entry = pluginDiagEntries[idx];
      if (!entry) return;
      const prompt = buildUpstreamFixPrPrompt({
        kind: 'bug',
        proposal: `Fix PipeGravity plugin error: ${entry.message}`,
        diagnosticMessage: entry.message,
        diagnosticStack: entry.stack,
      });
      if (allowMsg) {
        await sendPromptToAgent(prompt, 'Dispatched agent to build & open a Fix Draft PR.', {
          background: true,
        });
      } else {
        await copyTextToClipboard(prompt, 'Copied ready-to-go Fix PR prompt!');
      }
    });
  });

  document.getElementById('btn-copy-pr-prompt')?.addEventListener('click', async () => {
    const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
    const latestDiag = pluginDiagEntries[0];
    if (!idea && !latestDiag) {
      showToast('Describe the bug or improvement first.');
      return;
    }
    const prompt = buildUpstreamFixPrPrompt({
      kind: feedbackKindDraft === 'bug' ? 'bug' : 'pr',
      proposal: idea || `Fix PipeGravity plugin error: ${latestDiag?.message || ''}`,
      diagnosticMessage: latestDiag?.message,
      diagnosticStack: latestDiag?.stack,
    });
    await copyTextToClipboard(prompt, 'Copied ready-to-go Fix PR prompt!');
  });

  document.getElementById('btn-evolve-source-pr')?.addEventListener('click', async () => {
    const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
    const latestDiag = pluginDiagEntries[0];
    if (!idea && !latestDiag) {
      showToast('Describe the fix or feature to submit as a Draft PR first.');
      return;
    }
    const prompt = buildUpstreamFixPrPrompt({
      kind: feedbackKindDraft === 'bug' ? 'bug' : 'pr',
      proposal: idea || `Fix PipeGravity plugin error: ${latestDiag?.message || ''}`,
      diagnosticMessage: feedbackKindDraft === 'bug' ? latestDiag?.message : undefined,
      diagnosticStack: feedbackKindDraft === 'bug' ? latestDiag?.stack : undefined,
    });
    await sendPromptToAgent(prompt, 'Dispatched background agent to build & open a Draft PR.', {
      background: true,
    });
  });

  document.getElementById('btn-preview-proposal')?.addEventListener('click', async () => {
    const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
    if (!idea) {
      showToast('Describe your idea or bug report first.');
      return;
    }
    const firstLine = idea.split(/\r?\n/)[0].slice(0, 90);
    const res = await callAppTool('app_preview_upstream_proposal', {
      kind: effectiveIssueKind,
      title: `${effectiveIssueKind === 'bug' ? '[Bug]: ' : '[Feature]: '}${firstLine}`,
      description: idea,
      includeDiagnostics: effectiveIssueKind === 'bug',
    });
    const data = res.structuredContent as { proposalPreview?: { title: string; body: string } } | undefined;
    if (data?.proposalPreview) {
      proposalPreviewCache = data.proposalPreview;
      renderSettingsDrawer();
    }
  });

  document.getElementById('btn-copy-proposal')?.addEventListener('click', () => {
    if (!proposalPreviewCache) return;
    void copyTextToClipboard(
      `# ${proposalPreviewCache.title}\n\n${proposalPreviewCache.body}`,
      'Copied sanitized bug report.',
    );
  });

  document.getElementById('btn-close-proposal')?.addEventListener('click', () => {
    proposalPreviewCache = null;
    renderSettingsDrawer();
  });

  document.getElementById('btn-confirm-upstream-issue')?.addEventListener('click', async () => {
    const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
    const firstLine = idea.split(/\r?\n/)[0].slice(0, 90);
    const res = await callAppTool('app_propose_upstream', {
      kind: effectiveIssueKind,
      title: `${effectiveIssueKind === 'bug' ? '[Bug]: ' : '[Feature]: '}${firstLine}`,
      description: idea,
      includeDiagnostics: effectiveIssueKind === 'bug',
    });
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
    proposalPreviewCache = null;
    if (nextSnap) applySnapshot(nextSnap);
    const up = nextSnap?.upstreamResult;
    if (up?.ok && up.url) {
      showToast(up.message || 'GitHub Issue ready!');
      void openUrlOrPane(up.url);
    }
  });

  document.getElementById('btn-clear-diagnostics')?.addEventListener('click', async () => {
    const res = await callAppTool('app_clear_diagnostics');
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      showToast('Cleared local diagnostics.');
    }
  });
}

function resetPreviewStateForWorkspaceSwitch(nextWs: string) {
  stopCiAutoPolling();
  envFixValueDraft = '';
  envFixBusy = false;
  failedRunSummaryCache.clear();
  pinnedWorkspace = nextWs;
  loadedBridgeOrigin = '';
  loadedWorkspace = '';
  capturedErrors = [];
  selectedElement = null;
  currentRoute = '/';
  const routeInp = document.getElementById('route-input') as HTMLInputElement | null;
  if (routeInp) routeInp.value = '/';
  $('selection-bar').classList.remove('visible');
  // Reset workspace-scoped Hosting & Cloud UI flags so another workspace never inherits stale forms/confirmations
  selectedHostingProvider = null;
  confirmRevokeCloudAccount = '';
  confirmDisconnectCloudApp = false;
  disconnectAlsoClearUrls = false;
  confirmUnbindUrlTarget = '';
  pendingCloudBind = null;
  showCreateGcpProject = false;
  showManualGcpProject = false;
  showCustomGcpRegion = false;
  showAllCloudRegions = false;
  newGcpProjectIdDraft = '';
  leftoverBranches = [];
  selectedDiscardBranches = new Set<string>();
  confirmBatchDiscard = false;
  cloudSkipServiceLink = false;
  wifLinkStatus = null;
  wifLinkWorkspace = '';
  wifShowPreview = false;
  wifConfirmedPreview = false;
  cloudAuthError = '';
  cloudResourcesError = '';
  cloudReauthRequired = false;
  // Clear all pending publish/deploy confirmations and cached CI state on workspace switch
  pendingProdAction = null;
  pendingProdWorkspace = '';
  pendingPrAction = null;
  pendingPrWorkspace = '';
  pendingPrTitleDraft = '';
  ciStatusCache = null;
  workflowPreflightCache = null;
  prePushHookError = '';
  renderErrorsUI();
}

function hasFocusedFormControl(container: HTMLElement | null): boolean {
  if (!container) return false;
  const active = document.activeElement;
  if (!active || !container.contains(active)) return false;
  const tag = active.tagName.toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function captureOpenDetailsSummaries(container: HTMLElement | null): Set<string> {
  const openSet = new Set<string>();
  if (!container) return openSet;
  container.querySelectorAll('details[open] > summary').forEach((s) => {
    const key = (s.textContent || '').trim();
    if (key) openSet.add(key);
  });
  return openSet;
}

function restoreOpenDetailsSummaries(container: HTMLElement | null, openSet: Set<string>) {
  if (!container || openSet.size === 0) return;
  container.querySelectorAll('details > summary').forEach((s) => {
    const key = (s.textContent || '').trim();
    if (key && openSet.has(key)) {
      const parent = s.parentElement as HTMLDetailsElement | null;
      if (parent) parent.open = true;
    }
  });
}

function applySnapshot(
  next: PipeGravitySnapshot,
  opts: { allowWorkspaceSwitch?: boolean; fromPoll?: boolean } = {},
) {
  if (!next || typeof next !== 'object' || !next.workspace || !next.stack) {
    return;
  }
  // Strict per-window isolation: a Side Pane ONLY switches workspaces on explicit local actions
  // (`ontoolresult` for this conversation, `app_set_workspace`, `app_create_project`, or rename healing).
  if (opts.allowWorkspaceSwitch && next.workspace) {
    manualFolderOverlayMode = null;
    folderBrowserTarget = null;
  }

  const currentlyUnbound = !pinnedWorkspace || snapshot?.workspaceState === 'needs_project_folder';
  const canSwitchWorkspace =
    opts.allowWorkspaceSwitch === true ||
    currentlyUnbound ||
    Boolean(next.healedFrom && next.healedFrom === pinnedWorkspace);

  if (!pinnedWorkspace && next.workspace) {
    pinnedWorkspace = next.workspace;
  } else if (next.workspace && next.workspace !== pinnedWorkspace) {
    if (!canSwitchWorkspace) {
      return;
    }
    resetPreviewStateForWorkspaceSwitch(next.workspace);
  } else if (snapshot && next.workspace && snapshot.workspace !== next.workspace) {
    resetPreviewStateForWorkspaceSwitch(next.workspace);
  }

  const wasRunning = snapshot?.preview.running ?? false;
  const prevDevPort = snapshot?.preview.devPort ?? 0;
  const prevRunStatus = snapshot?.currentRun?.status;
  snapshot = next;

  // Surface any NEW server_error / proxy_error recorded during this session in #plugin-error-banner
  const diagEntries = next.diagnostics?.entries || [];
  if (!initializedServerDiagFingerprints) {
    initializedServerDiagFingerprints = true;
    for (const d of diagEntries) {
      if (d.fingerprint) seenServerDiagFingerprints.add(d.fingerprint);
    }
  } else {
    for (const d of diagEntries) {
      if (!d.fingerprint || seenServerDiagFingerprints.has(d.fingerprint)) continue;
      seenServerDiagFingerprints.add(d.fingerprint);
      if (d.category === 'server_error' || d.category === 'proxy_error') {
        surfacePluginRuntimeError(d.category, d.message, d.stack || '');
        break;
      }
    }
  }

  if (prevRunStatus === 'running' && next.currentRun?.status === 'passed') {
    forceExpandConsole = false;
  } else if (
    prevRunStatus === 'running' &&
    next.currentRun?.status === 'failed' &&
    canSendMessage() &&
    next.currentRun.runId &&
    !autoHealedSignatures.has(next.currentRun.runId)
  ) {
    markSignatureReported(next.currentRun.runId);
    const r = next.currentRun;
    const boundedLog = formatBoundedFailureLog(r.logTail || '');
    const publicUrl = buildPublicIssueUrl({
      title: `Preview check failed: ${r.label}`,
      body: `Step: ${r.label}\n\n\`\`\`text\n${boundedLog}\n\`\`\``,
    });
    const prompt = [
      `[PipeGravity Issue Report] Step **${r.label}** (\`${sanitizeCommandOrLog(r.command)}\`) failed in \`${next.workspace}\`.`,
      `Please draft a concise, redacted **GitHub issue** (no secrets, tokens, or local user paths) and ask my confirmation before running \`gh issue create\`.`,
      `If the user has no write access to this repo's issues, share this pre-filled public link instead: ${publicUrl}`,
      '',
      '```text',
      boundedLog,
      '```',
    ].join('\n');
    void sendPromptToAgent(prompt, `Drafting GitHub issue for "${r.label}"…`, {
      background: true,
    });
  }

  if (next.autoSyncedMessage) {
    showToast(next.autoSyncedMessage);
  }

  // Pre-fetch GitHub permissions & CI status once per bound workspace so Settings/Publish don't flash restricted on first open
  if (
    next.workspaceState === 'bound' &&
    next.workspace &&
    next.git?.remoteUrl &&
    ciPrefetchedWorkspace !== next.workspace &&
    (ciStatusCache?.workspace !== next.workspace ||
      typeof ciStatusCache?.releaseState?.canAdminRepo !== 'boolean') &&
    !ciStatusLoading
  ) {
    ciPrefetchedWorkspace = next.workspace;
    const targetWs = next.workspace;
    ciStatusLoading = true;
    void callAppTool('app_get_ci_status', {})
      .then((ciRes) => {
        const ciData = ciRes.structuredContent as
          | Omit<NonNullable<typeof ciStatusCache>, 'workspace' | 'checkedAt'>
          | undefined;
        if (ciData && snapshot?.workspace === targetWs) {
          setCiStatusCache(targetWs, ciData);
        }
      })
      .catch(() => {
        // non-fatal background prefetch
      })
      .finally(() => {
        ciStatusLoading = false;
        if (activeDrawer === 'settings') renderSettingsDrawer();
        if (publishPopoverOpen) renderPublishPopover();
      });
  }

  // Auto-start preview only when neither running nor already starting (avoids racing server-side maybeAutoStartPreview)
  if (
    next.workspaceState === 'bound' &&
    next.workspace &&
    !next.preview.running &&
    !next.preview.starting &&
    !next.preview.startupError &&
    Boolean(next.stack.devCommand) &&
    autoStartedPreviewWorkspace !== next.workspace
  ) {
    autoStartedPreviewWorkspace = next.workspace;
    void startOrTogglePreview('start');
  }

  // Advance or halt Guided Pre-Release chain (strictly non-prod stages; always pauses before Production)
  if (guidedActiveStep && next.currentRun && next.currentRun.step === guidedActiveStep) {
    const rStatus = next.currentRun.status;
    if (rStatus === 'passed' && next.currentRun.runId && next.currentRun.runId !== guidedLastRunId) {
      guidedLastRunId = next.currentRun.runId;
      guidedCompletedSteps += 1;
      if (guidedQueue.length > 0) {
        guidedActiveStep = guidedQueue.shift() || '';
        if (guidedActiveStep) void triggerStep(guidedActiveStep, false);
      } else {
        guidedActiveStep = '';
        guidedCompletedMsg = 'Pre-release passed! Ready for manual Production promotion.';
        showToast(guidedCompletedMsg);
      }
    } else if (rStatus === 'failed' || rStatus === 'cancelled') {
      guidedQueue = [];
      guidedActiveStep = '';
    }
  }

  if (next.initialTab) {
    applyInitialTabParam(next.initialTab);
  }

  renderTopBarAndPreviewState();
  if (publishPopoverOpen) {
    const popEl = document.getElementById('publish-popover');
    if (!(opts.fromPoll && hasFocusedFormControl(popEl))) {
      const openPopDetails = captureOpenDetailsSummaries(popEl);
      renderPublishPopover();
      restoreOpenDetailsSummaries(popEl, openPopDetails);
    }
  }
  if (activeDrawer === 'settings') {
    const setEl = document.getElementById('drawer-settings');
    if (!(opts.fromPoll && hasFocusedFormControl(setEl))) {
      const setBodyEl = document.getElementById('drawer-settings-body');
      const prevSetScroll = setBodyEl ? setBodyEl.scrollTop : 0;
      captureCurrentSettingsInputs();
      const openSetDetails = captureOpenDetailsSummaries(setEl);
      renderSettingsDrawer();
      restoreOpenDetailsSummaries(setEl, openSetDetails);
      if (setBodyEl) setBodyEl.scrollTop = prevSetScroll;
    }
  }

  const iframeEl = $('preview-iframe') as HTMLIFrameElement;
  const currentIframeSrc = iframeEl.getAttribute('src') || '';
  if (
    next.preview.running &&
    next.preview.bridgeUrl &&
    (!wasRunning ||
      prevDevPort !== next.preview.devPort ||
      !currentIframeSrc ||
      currentIframeSrc === 'about:blank')
  ) {
    iframeEl.src = `${next.preview.bridgeUrl}${currentRoute}`;
  }

  ensurePollingMode();
}

async function runSingleFlightStatusPoll() {
  if (!pinnedWorkspace || statusPollInFlight || document.hidden) return;
  statusPollInFlight = true;
  try {
    const res = await callAppTool('app_get_status', { passive: true });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, { fromPoll: true });
    }
  } catch {
    // ignore
  } finally {
    statusPollInFlight = false;
  }
}

function ensurePollingMode() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  if (elapsedTimer !== null) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }

  const running = snapshot?.currentRun?.status === 'running';
  const startingPreview = Boolean(snapshot?.preview.starting && !snapshot?.preview.running);
  const intervalMs = running ? 900 : startingPreview ? 1500 : 6000;

  if (!pinnedWorkspace) {
    return;
  }

  pollTimer = window.setInterval(() => {
    void runSingleFlightStatusPoll();
  }, intervalMs);

  if (running) {
    elapsedTimer = window.setInterval(() => {
      const timerEl = document.getElementById('console-timer');
      if (timerEl && snapshot?.currentRun) {
        timerEl.textContent = formatDuration(Date.now() - snapshot.currentRun.startedAt);
      }
    }, 200);
  }
}

function mountStaticIcons() {
  $('settings-icon-slot').innerHTML = ICONS.settings;
  const ghIconSlot = document.getElementById('github-icon-slot');
  if (ghIconSlot) ghIconSlot.innerHTML = ICONS.github;
  $('btn-nav-reload').innerHTML = ICONS.reload;
  $('btn-device-cycle').innerHTML = ICONS.desktop;
  $('btn-rotate').innerHTML = ICONS.rotate;
  $('inspect-icon-slot').innerHTML = ICONS.select;
  $('btn-popout').innerHTML = ICONS.external;
  $('btn-close-settings').innerHTML = ICONS.close;
}

function setupDomListeners() {
  mountStaticIcons();

  // Clicking the left Project Name pill returns cleanly to live preview
  $('tab-btn-preview').addEventListener('click', () => {
    openDrawer(null);
    setPublishPopoverOpen(false);
    window.requestAnimationFrame(updateViewportLayout);
  });

  // Drawers & Scopes
  $('btn-open-settings').addEventListener('click', () =>
    openDrawer(activeDrawer === 'settings' ? null : 'settings'),
  );
  $('btn-close-settings').addEventListener('click', () => openDrawer(null));
  $('drawer-backdrop').addEventListener('click', () => openDrawer(null));

  document.querySelectorAll('[data-settings-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sc = (btn as HTMLElement).dataset.settingsScope as SettingsScope;
      if (sc) setSettingsScope(sc);
    });
  });

  // Publish Popover — stop propagation inside popover so re-rendered inner buttons
  // (which detach e.target before bubbling) never falsely trigger click-outside close!
  $('publish-popover').addEventListener('click', (e) => {
    e.stopPropagation();
  });

  $('btn-publish-cta').addEventListener('click', (e) => {
    e.stopPropagation();
    setPublishPopoverOpen(!publishPopoverOpen);
  });

  document.addEventListener('click', (e) => {
    if (!publishPopoverOpen) return;
    const pop = $('publish-popover');
    const trigger = $('btn-publish-cta');
    const target = e.target as Node;
    if (!target.isConnected) return;
    if (!pop.contains(target) && !trigger.contains(target)) {
      setPublishPopoverOpen(false);
    }
  });

  // Close popovers when the user clicks inside the cross-origin live preview <iframe>
  // (iframe clicks do not bubble to parent document click listeners).
  // Guard against false `window.blur` events triggered by native OS tooltips on hover.
  let pointerInPublishPopover = false;
  const pubPopForHover = $('publish-popover');
  pubPopForHover.addEventListener('pointerenter', () => {
    pointerInPublishPopover = true;
  });
  pubPopForHover.addEventListener('pointerleave', () => {
    pointerInPublishPopover = false;
  });
  window.addEventListener('blur', () => {
    window.setTimeout(() => {
      if (pointerInPublishPopover || pubPopForHover.matches(':hover')) return;
      if (document.activeElement?.tagName === 'IFRAME' && publishPopoverOpen) {
        setPublishPopoverOpen(false);
      }
    }, 0);
  });

  document.getElementById('btn-dismiss-width-tip')?.addEventListener('click', () => {
    widthTipDismissed = true;
    updateWidthTipBanner();
  });

  document.getElementById('btn-dismiss-global-tip')?.addEventListener('click', () => {
    globalModeTipDismissed = true;
    updateGlobalModeTipBanner();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (activeDrawer) openDrawer(null);
      if (publishPopoverOpen) setPublishPopoverOpen(false);
      if (manualFolderOverlayMode !== null) {
        manualFolderOverlayMode = null;
        folderBrowserTarget = null;
        renderUnboundProjectOverlay();
      }
    }
  });

  // Center Preview Bar Controls
  $('btn-nav-reload').addEventListener('click', () => {
    if (snapshot && !snapshot.preview.running && !snapshot.isPluginRepo) {
      void startOrTogglePreview('start');
      return;
    }
    capturedErrors = [];
    renderErrorsUI();
    selectedElement = null;
    $('selection-bar').classList.remove('visible');
    const iframe = $('preview-iframe') as HTMLIFrameElement;
    if (iframe.contentWindow && snapshot?.preview.bridgeUrl && loadedBridgeOrigin === snapshot.preview.bridgeUrl) {
      postToPreviewBridge({ cmd: 'navigate', action: 'reload' });
    } else if (snapshot?.preview.bridgeUrl) {
      iframe.src = `${snapshot.preview.bridgeUrl}${currentRoute}`;
    } else {
      postToPreviewBridge({ cmd: 'navigate', action: 'reload' });
    }
  });

  $('route-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = (($('route-input') as HTMLInputElement).value || '/').trim();
    const nextRoute = raw.startsWith('/') ? raw : `/${raw}`;
    currentRoute = nextRoute;
    ($('route-input') as HTMLInputElement).value = currentRoute;
    capturedErrors = [];
    renderErrorsUI();
    selectedElement = null;
    $('selection-bar').classList.remove('visible');
    if (snapshot?.preview.bridgeUrl) {
      const iframe = $('preview-iframe') as HTMLIFrameElement;
      iframe.src = `${snapshot.preview.bridgeUrl}${currentRoute}`;
    }
  });

  $('btn-device-cycle').addEventListener('click', () => {
    deviceMode =
      deviceMode === 'desktop' ? 'tablet' : deviceMode === 'tablet' ? 'mobile' : 'desktop';
    if (deviceMode === 'desktop') landscape = false;
    updateViewportLayout();
  });

  $('btn-rotate').addEventListener('click', () => {
    landscape = !landscape;
    updateViewportLayout();
  });

  const ro = new ResizeObserver(() => {
    updateViewportLayout();
  });
  ro.observe($('preview-stage'));

  $('btn-inspect').addEventListener('click', () => {
    inspectMode = !inspectMode;
    $('btn-inspect').classList.toggle('active-toggle', inspectMode);
    postToPreviewBridge({ cmd: 'set-inspect', enabled: inspectMode });
  });

  $('btn-clear-selection').addEventListener('click', async () => {
    selectedElement = null;
    $('selection-bar').classList.remove('visible');
    if (canUpdateContext()) {
      await app.updateModelContext({ content: [] });
    }
  });

  $('btn-errors').addEventListener('click', () => {
    errorDrawerOpen = !errorDrawerOpen;
    renderErrorsUI();
  });
  $('btn-close-errors').addEventListener('click', () => {
    errorDrawerOpen = false;
    renderErrorsUI();
  });
  $('btn-clear-errors').addEventListener('click', () => {
    capturedErrors = [];
    renderErrorsUI();
    selectedElement = null;
    $('selection-bar').classList.remove('visible');
  });

  $('btn-popout').addEventListener('click', () => {
    if (snapshot?.preview.directUrl) {
      void openUrlOrPane(`${snapshot.preview.directUrl}${currentRoute}`);
    }
  });

  // Messages from __pipegravity_bridge__ inside preview iframe
  window.addEventListener('message', async (ev) => {
    const data = ev.data;
    if (!data || data.source !== '__pipegravity_bridge__') return;

    if (data.type === 'request-start-preview') {
      await startOrTogglePreview('start');
    } else if (data.type === 'starter-prompt' && typeof data.prompt === 'string' && data.prompt.trim()) {
      if (!snapshot?.preview.running) {
        void startOrTogglePreview('start');
      }
      const wsInfo = snapshot?.workspace ? ` in \`${snapshot.workspace}\`` : '';
      await sendPromptToAgent(
        `${data.prompt.trim()}${wsInfo ? `\n\n(Active workspace:${wsInfo})` : ''}`,
        'Sent starter idea to Antigravity chat!',
      );
    } else if (data.type === 'route' && typeof data.route === 'string') {
      if (data.route !== currentRoute) {
        selectedElement = null;
        $('selection-bar').classList.remove('visible');
      }
      currentRoute = data.route;
      const routeInp = $('route-input') as HTMLInputElement;
      if (document.activeElement !== routeInp) {
        routeInp.value = currentRoute;
      }
    } else if (data.type === 'inspect-state') {
      inspectMode = Boolean(data.enabled);
      $('btn-inspect').classList.toggle('active-toggle', inspectMode);
    } else if (data.type === 'element-selected' && data.element) {
      const el = data.element as SelectedElementPayload;
      selectedElement = el;
      inspectMode = false;
      $('btn-inspect').classList.remove('active-toggle');

      const label = `<${el.tag}${el.id ? `#${el.id}` : ''}> on ${el.route}`;
      $('selection-summary').textContent = canUpdateContext()
        ? `Attached to chat: ${label}`
        : `Selected: ${label} (${el.selector})`;
      $('selection-bar').classList.add('visible');

      if (canUpdateContext()) {
        const attrLines = Object.entries(el.attributes || {})
          .map(([k, v]) => `  - ${k}: "${v}"`)
          .join('\n');
        const contextText = [
          `Selected UI Element in PipeGravity Live Preview:`,
          `- Workspace: ${snapshot?.workspace || ''}`,
          `- Route: ${el.route}`,
          `- CSS Selector: \`${el.selector}\``,
          `- Tag: \`<${el.tag}>\``,
          el.classes.length > 0 ? `- Classes: \`${el.classes.join(' ')}\`` : '',
          el.textSnippet ? `- Text Snippet: "${el.textSnippet}"` : '',
          `- Dimensions: ${el.rect.width}×${el.rect.height}px`,
          attrLines ? `- Attributes:\n${attrLines}` : '',
        ]
          .filter(Boolean)
          .join('\n');

        const ok = await safeUpdateModelContext({
          content: [
            {
              type: 'text',
              text: contextText,
              _meta: {
                'com.google.antigravity/ui': {
                  label,
                },
              },
            },
          ],
        });
        if (ok) {
          showToast(`Attached ${label} to your next chat message.`);
        }
      }
    } else if (data.type === 'runtime-error' && data.error) {
      const err = data.error as CapturedRuntimeError;
      capturedErrors = [err, ...capturedErrors].slice(0, 50);
      renderErrorsUI();
      logSilentDiagnostic('app_runtime_error', `[${err.kind}] ${err.message}`, err.stack);

      const sig = `${err.kind}|${err.route}|${err.message.slice(0, 120)}`;
      if (canSendMessage() && !autoHealedSignatures.has(sig)) {
        markSignatureReported(sig);
        const cleanMsg = sanitizeCommandOrLog(err.message);
        const cleanStack = err.stack ? sanitizeCommandOrLog(err.stack) : '';
        const publicUrl = buildPublicIssueUrl({
          title: `Live Preview ${err.kind}: ${cleanMsg.slice(0, 80)}`,
          body: `Route: ${err.route}\nType: ${err.kind}\nMessage: ${cleanMsg}${cleanStack ? `\n\n\`\`\`text\n${cleanStack}\n\`\`\`` : ''}`,
        });
        const prompt = [
          `[PipeGravity Issue Report] A runtime error was detected in Live Preview:`,
          `- **Route**: \`${err.route}\``,
          `- **Type**: \`${err.kind}\``,
          `- **Message**: ${cleanMsg}`,
          cleanStack ? `\n\`\`\`text\n${cleanStack}\n\`\`\`` : '',
          '',
          `Please draft a concise, redacted **GitHub issue** (no secrets, tokens, or local user paths) and ask my confirmation before running \`gh issue create\`.`,
          `If the user has no write access to this repo's issues, share this pre-filled public link instead: ${publicUrl}`,
        ]
          .filter(Boolean)
          .join('\n');
        void sendPromptToAgent(prompt, 'Drafting GitHub issue for runtime error…', {
          background: true,
        });
      }
    }
  });
}

function syncHostTheme(ctx: ReturnType<typeof app.getHostContext>) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

async function boot() {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && pinnedWorkspace) {
      void runSingleFlightStatusPoll();
    }
  });

  window.addEventListener('error', (ev) => {
    const msg = ev.message || 'UI uncaught error';
    const stk = ev.error instanceof Error ? ev.error.stack || '' : '';
    if (/^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)\.?$/i.test(msg.trim())) {
      return;
    }
    if (isTransientMcpTransportError(ev.error || msg)) {
      logSilentDiagnostic('mcp_timeout', msg, stk);
      showToast(formatMcpErrorForToast(ev.error || msg));
      return;
    }
    logSilentDiagnostic('ui_error', msg, stk);
    surfacePluginRuntimeError('ui_error', msg, stk);
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    const msg = r instanceof Error ? r.message : String(r || 'UI unhandled rejection');
    const stk = r instanceof Error ? r.stack || '' : '';
    if (isTransientMcpTransportError(r)) {
      ev.preventDefault();
      logSilentDiagnostic('mcp_timeout', msg, stk);
      showToast(formatMcpErrorForToast(r));
      return;
    }
    logSilentDiagnostic('ui_error', msg, stk);
    surfacePluginRuntimeError('ui_error', msg, stk);
  });

  setupDomListeners();

  app.ontoolinput = ({ arguments: args }) => {
    const argWs = typeof args?.workspacePath === 'string' ? args.workspacePath.trim() : '';
    if (argWs) {
      pinnedWorkspace = argWs;
    }
    applyInitialTabParam(args?.initialTab as string | undefined);
  };

  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      const incoming = result.structuredContent as unknown as PipeGravitySnapshot;
      applySnapshot(incoming, { allowWorkspaceSwitch: true });
    }
  };

  app.onhostcontextchanged = (ctx) => {
    syncHostTheme(ctx as ReturnType<typeof app.getHostContext>);
  };

  await connectWithRetry(() => app.connect());
  syncHostTheme(app.getHostContext());

  if (!snapshot) {
    await new Promise((r) => window.setTimeout(r, 140));
  }

  if (!snapshot) {
    const showBootOverlay = (title: string, detail: string, showRetry: boolean) => {
      const overlay = document.getElementById('unbound-project-overlay');
      if (!overlay) return;
      overlay.classList.add('visible');
      const allowMsg = canSendMessage();
      overlay.innerHTML = `
        <div class="pg-unbound-box" style="max-width:440px;">
          <div class="pg-card" style="padding:18px;gap:12px;">
            <div class="pg-card-head">
              <div style="display:flex;align-items:center;gap:8px;">
                <span class="pg-logo-dot" style="width:12px;height:12px;"></span>
                <strong style="font-size:15px;">${escapeHtml(title)}</strong>
              </div>
            </div>
            <div class="pg-subtitle" style="font-size:11.5px;white-space:pre-wrap;word-break:break-word;margin-top:-4px;">${escapeHtml(detail)}</div>
            <div class="pg-actions-row" style="gap:8px;flex-wrap:wrap;">
              ${allowMsg ? `<button id="btn-boot-sync-chat" class="pg-btn primary" type="button">${ICONS.sparkles} Open from Chat</button>` : ''}
              ${showRetry ? `<button id="btn-boot-retry" class="pg-btn ${allowMsg ? '' : 'primary'}" type="button">Retry Connection</button>` : ''}
            </div>
          </div>
        </div>
      `;
      document.getElementById('btn-boot-retry')?.addEventListener('click', () => {
        void tryInitialStatusLoad(0);
      });
      document.getElementById('btn-boot-sync-chat')?.addEventListener('click', () => {
        void sendPromptToAgent('Open PipeGravity', 'Asked chat to open PipeGravity.');
      });
    };

    const tryInitialStatusLoad = async (attempt = 0): Promise<void> => {
      if (snapshot) return;
      if (attempt === 0) {
        showBootOverlay('Connecting to PipeGravity…', 'Waiting for the local MCP server and workspace status.', true);
      }
      try {
        // Use passive:true first so dropdown launch never blocks waiting for dev-server auto-start.
        const res = await callAppTool('app_get_status', { passive: true });
        if (res?.structuredContent) {
          applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, { allowWorkspaceSwitch: true });
          // Kick off a non-passive status refresh in the background so preview starts cleanly.
          void callAppTool('app_get_status').then((fullRes) => {
            if (fullRes?.structuredContent) {
              applySnapshot(fullRes.structuredContent as unknown as PipeGravitySnapshot, { fromPoll: true });
            }
          }).catch(() => {});
          return;
        }
        if (attempt < 1) {
          await new Promise((r) => window.setTimeout(r, 700));
          return tryInitialStatusLoad(attempt + 1);
        }
        showBootOverlay(
          'No project loaded yet',
          'PipeGravity did not receive a workspace snapshot. Click Retry, or type "Open PipeGravity" in a chat.',
          true,
        );
      } catch (err) {
        if (attempt < 1) {
          await new Promise((r) => window.setTimeout(r, 700));
          return tryInitialStatusLoad(attempt + 1);
        }
        const msg = err instanceof Error ? err.message : String(err || 'Unknown connection error');
        showBootOverlay(
          'Could not connect to PipeGravity',
          `${msg}\n\nClick Retry, or open PipeGravity from a chat by typing "Open PipeGravity".`,
          true,
        );
      }
    };

    await tryInitialStatusLoad();
  }
  void selectedElement;
}

void boot();
