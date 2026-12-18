// SPDX-License-Identifier: AGPL-3.0-only
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { ICONS } from './icons';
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
  CheckpointCommit,
  CloudAccountItem,
  CloudAuthResult,
  CloudProjectItem,
  PipeGravitySnapshot,
  SelectedElementPayload,
  StepRecord,
} from './types';

const app = new App({ name: 'PipeGravity', version: '0.3.12' }, {});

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

type SettingsScope = 'project' | 'github' | 'checks' | 'cloud' | 'about';
type FeedbackKind = 'feature' | 'bug' | 'pr' | 'discussion';

const SCOPE_TAGLINES: Record<SettingsScope, string> = {
  project: 'Folder, preview server & .env',
  github: 'Branches, sync & pull requests',
  checks: 'OpenSpec, lint & Playwright tests',
  cloud: 'Live URLs & deploy commands',
  about: 'Version, privacy & GitHub feedback',
};

let snapshot: PipeGravitySnapshot | null = null;
let pinnedWorkspace = '';
let loadedWorkspace = '';
let newProjectNameDraft = '';
let newProjectParentDraft = '';
let existingFolderDraft = '';
let cloneRepoUrlDraft = '';
let cloneInFlight = false;
let manualFolderOverlayMode: 'choose' | 'create' | 'clone' | null = null;
let welcomeTab: 'create' | 'open' | 'clone' = 'create';
let folderBrowserTarget: 'open_existing' | 'new_parent' | null = null;
let folderBrowserData: BrowseFoldersResult | null = null;
let folderBrowserLoading = false;
let checkpoints: CheckpointCommit[] = [];
let activeDrawer: 'history' | 'settings' | null = null;
let publishPopoverOpen = false;
let forceExpandConsole = false;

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
let pendingRestore: { hash: string; mode: 'restore' | 'revert' } | null = null;
let commitMessageDraft = '';
let newBranchDraft = '';
let showPublishForm = false;
let publishRepoNameDraft = '';
let publishVisibilityDraft: 'private' | 'public' = 'private';
let showRemoteForm = false;
let remoteUrlDraft = '';
let confirmDisconnectRemote = false;
let showPrForm = false;
let showPublishPrForm = false;
let prSubmitInFlight = false;
let prBranchDraft = '';
let prTitleDraft = '';
let prDraftMode = true;
let prTargetRepoDraft: 'upstream' | 'origin' = 'upstream';
let gitNameDraft = '';
let gitEmailDraft = '';
let mergeConflictHint = false;
let settingsScope: SettingsScope = 'project';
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
const buildSpecSentUntil: Record<string, number> = {};
let widthTipDismissed = false;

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
let cloudProjectsLoading = false;
let cloudCreateProjectInFlight = false;
let showCreateGcpProject = false;
let showManualGcpProject = false;
let showCustomGcpRegion = false;
let newGcpProjectIdDraft = '';
let cloudGcloudInstalled = true;
let cloudAccounts: CloudAccountItem[] = [];
const cloudProjectsByAccount: Record<string, CloudProjectItem[]> = {};
let cloudAuthError = '';
let cloudReauthRequired = false;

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
const autoHealedSignatures = new Set<string>();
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
    `- **PipeGravity Version**: v0.3.12 (detected framework context: \`${fw}\`)`,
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
      ? 'Steps: 1) Keep the fix 100% project-agnostic, zero-runtime-dependency (`node:*` only), `AGPL-3.0-only`, and add a Vitest regression test. 2) Run `npm run verify && npm run check:smoke`. 3) Install locally (`bash scripts/install.sh --archive dist/pipegravity.zip`) so the user can preview the fix immediately. 4) Push to their fork and open a **Draft PR** on `rbaccaro/pipegravity` with the sanitized root cause & test results in the PR body.'
      : 'Steps: 1) Keep the fix 100% project-agnostic, zero-runtime-dependency (`node:*` only), `AGPL-3.0-only`, and add a Vitest regression test. 2) Run `npm run verify && npm run check:smoke`. 3) Install locally (`bash scripts/install.sh --archive dist/pipegravity.zip`) so the user is unblocked immediately. 4) Print a short, secret-free summary the user can paste into a GitHub Issue.',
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
      <button id="btn-banner-review-about" class="pg-btn" type="button">${ghAuthed ? 'Review in About' : 'Open Issue / Sign In'}</button>
    </div>
  `;

  document.getElementById('btn-dismiss-plugin-err')?.addEventListener('click', () => {
    dismissedPluginErrorKeys.add(err.message.slice(0, 140));
    activePluginError = null;
    renderPluginErrorBanner();
  });

  document.getElementById('btn-banner-review-about')?.addEventListener('click', () => {
    feedbackKindDraft = 'pr';
    evolvePromptDraft = `Fix plugin runtime error: ${err.message}`;
    activePluginError = null;
    renderPluginErrorBanner();
    openDrawer('settings', 'about');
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
      openDrawer('settings', 'about');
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

  const finalPrompt = /reply in the user'?s.*language/i.test(prompt)
    ? prompt
    : `${prompt}\n\n(Reply in the user's conversation language.)`;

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
  try {
    const res = await requestToggleAuxPane('browserView', url);
    if (!res?.isError) return;
  } catch {
    // Fall back below
  }
  try {
    await app.openLink({ url });
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

async function openWorkspaceFile(fileUri: string) {
  if (!fileUri) return;
  try {
    const res = await requestToggleAuxPane('fileView', fileUri);
    if (res?.isError) {
      showToast('Side-pane file view is unavailable in full-page view.');
    }
  } catch {
    showToast('Could not open file in editor.');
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

  $('btn-open-history').classList.toggle('active', activeDrawer === 'history');
  $('btn-open-settings').classList.toggle('active', activeDrawer === 'settings');
}

function setPublishPopoverOpen(open: boolean) {
  publishPopoverOpen = open;
  if (open && activeDrawer !== null) {
    openDrawer(null);
  }
  $('publish-popover').classList.toggle('open', publishPopoverOpen);
  syncNavHighlights();
  if (publishPopoverOpen) {
    renderPublishPopover();
  }
}

function openDrawer(drawer: 'history' | 'settings' | null, scope?: SettingsScope) {
  activeDrawer = drawer;
  if (drawer !== null) {
    publishPopoverOpen = false;
    $('publish-popover').classList.remove('open');
  }
  if (scope) {
    setSettingsScope(scope);
  }

  $('drawer-backdrop').classList.toggle('open', drawer !== null);
  $('drawer-history').classList.toggle('open', drawer === 'history');
  $('drawer-settings').classList.toggle('open', drawer === 'settings');
  syncNavHighlights();

  if (drawer === 'history') {
    renderHistoryDrawer();
    void refreshCheckpoints();
  } else if (drawer === 'settings') {
    renderSettingsDrawer();
  }
}

function setSettingsScope(scope: SettingsScope) {
  captureCurrentSettingsInputs();
  settingsScope = scope;
  (['project', 'github', 'checks', 'cloud', 'about'] as const).forEach((s) => {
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
  } else if (rawTab === 'history') {
    openDrawer('history');
  } else if (rawTab === 'support' || rawTab === 'about') {
    openDrawer('settings', 'about');
  } else if (rawTab === 'settings' || rawTab === 'tools') {
    openDrawer('settings', 'project');
  }
}

function updateWidthTipBanner() {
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

function renderStepPill(label: string, rec?: StepRecord): string {
  if (!rec) return '';
  if (rec.status === 'running') {
    return `<span class="pg-badge warning">${escapeHtml(label)} · Running…</span>`;
  }
  if (rec.status === 'passed') {
    return `<span class="pg-badge success">✓ ${escapeHtml(label)} ${formatDuration(rec.durationMs)}</span>`;
  }
  if (rec.status === 'cancelled') {
    return `<span class="pg-badge">${escapeHtml(label)} · Stopped</span>`;
  }
  return `<span class="pg-badge danger">✗ ${escapeHtml(label)}</span>`;
}

async function startOrTogglePreview(explicitAction?: 'start' | 'stop' | 'restart') {
  if (!snapshot) return;
  const action = explicitAction || (snapshot.preview.running ? 'stop' : 'start');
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
    if (action === 'restart' && nextSnap.preview.running && nextSnap.preview.bridgeUrl) {
      const iframe = $('preview-iframe') as HTMLIFrameElement;
      iframe.src = `${nextSnap.preview.bridgeUrl}${currentRoute}`;
      showToast('Restarted preview server.');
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
    openDrawer('settings', 'project');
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
  if (!newProjectParentDraft && suggestedParent) {
    newProjectParentDraft = suggestedParent;
  }
  const allowMsg = canSendMessage();
  const openIdeProjects = snapshot.openIdeProjects || [];
  const activeTab: 'create' | 'open' | 'clone' =
    manualFolderOverlayMode === 'choose'
      ? 'open'
      : manualFolderOverlayMode === 'create'
        ? 'create'
        : manualFolderOverlayMode === 'clone'
          ? 'clone'
          : openIdeProjects.length > 0
            ? 'open'
            : welcomeTab;

  // Auto-load the visual folder browser when viewing "Open"
  if (activeTab === 'open' && !folderBrowserData && !folderBrowserLoading) {
    const startDir =
      existingFolderDraft.trim() ||
      (snapshot.workspace ? snapshot.workspace.replace(/[\\/][^\\/]+$/, '') : '') ||
      suggestedParent ||
      undefined;
    void loadFolderBrowser(startDir, 'open_existing');
  }

  const locationPickerRow = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;">
      <span class="pg-subtitle" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
        ${
          newProjectParentDraft
            ? `Location: <code title="${escapeHtml(newProjectParentDraft)}">${escapeHtml(formatShortFolderPath(newProjectParentDraft))}</code>`
            : '<strong>Choose save location</strong>'
        }
      </span>
      <button id="btn-browse-parent" class="pg-pub-link-btn" type="button">
        ${folderBrowserTarget === 'new_parent' ? 'Hide' : newProjectParentDraft ? 'Change' : 'Browse…'}
      </button>
    </div>
    ${renderFolderBrowserWidget('new_parent')}
  `;

  overlay.innerHTML = `
    <div class="pg-unbound-box" style="max-width:450px;">
      <div class="pg-card" style="padding:16px;gap:12px;">
        <div class="pg-card-head">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="pg-logo-dot" style="width:12px;height:12px;"></span>
            <strong style="font-size:14.5px;">${isUnbound ? 'Welcome to PipeGravity' : 'Project Folder'}</strong>
          </div>
          ${
            !isUnbound && snapshot.workspace
              ? `<button id="btn-cancel-folder-overlay" class="pg-pub-link-btn" type="button">← Back</button>`
              : ''
          }
        </div>
        <div class="pg-subtitle" style="margin-top:-6px;">
          ${
            activeTab === 'create'
              ? 'Create a fresh app folder with live preview &amp; version history.'
              : activeTab === 'clone'
                ? 'Clone any GitHub or Git repository URL into a local folder.'
                : 'Open an existing project folder from your computer.'
          }
        </div>

        ${
          allowMsg && isUnbound
            ? `<button id="btn-ask-chat-folder" class="pg-btn" style="width:100%;height:34px;border-color:rgba(37,99,235,0.35);background:var(--pg-accent-soft);" type="button">
                 ${ICONS.sparkles} Connect This Chat's Project Folder
               </button>`
            : ''
        }

        ${
          isUnbound && openIdeProjects.length === 0 && (snapshot.recentProjects?.length || 0) > 0
            ? `<div style="display:flex;flex-direction:column;gap:5px;">
                 <div class="pg-subtitle" style="font-size:11px;font-weight:600;">Recent Projects</div>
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

        <div class="pg-choice-pills cols-3" role="tablist" aria-label="Onboarding mode">
          <button class="pg-choice-pill ${activeTab === 'create' ? 'active' : ''}" data-welcome-tab="create" type="button">${ICONS.plus} New</button>
          <button class="pg-choice-pill ${activeTab === 'open' ? 'active' : ''}" data-welcome-tab="open" type="button">${ICONS.folder} Open</button>
          <button class="pg-choice-pill ${activeTab === 'clone' ? 'active' : ''}" data-welcome-tab="clone" type="button">${ICONS.branch} Clone Git</button>
        </div>

        ${
          activeTab === 'create'
            ? `
          <div class="pg-field-grid">
            <label class="pg-field-label">Project Name
              <input id="unbound-proj-name" class="pg-input" type="text" placeholder="e.g. cozy-bakery" value="${escapeHtml(newProjectNameDraft)}" />
            </label>
          </div>
          ${locationPickerRow}
          <button id="btn-create-unbound-proj" class="pg-pub-cta-pill" style="width:100%;" type="button">
            ${ICONS.sparkles} Create &amp; Launch Preview
          </button>
        `
            : activeTab === 'clone'
              ? `
          <div class="pg-field-grid">
            <label class="pg-field-label">Git Repository URL
              <input id="unbound-clone-url" class="pg-input mono" type="text" placeholder="https://github.com/owner/repo or owner/repo" value="${escapeHtml(cloneRepoUrlDraft)}" />
            </label>
          </div>
          ${locationPickerRow}
          <button id="btn-clone-repo" class="pg-pub-cta-pill" style="width:100%;" ${cloneInFlight ? 'disabled' : ''} type="button">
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
                         <span class="pg-badge">${escapeHtml(item.framework)}</span>
                         <button class="pg-btn primary" data-open-folder="${escapeHtml(item.workspace)}" type="button">Open</button>
                       </div>`,
                     )
                     .join('')}
                 </div>`
              : ''
          }

          ${
            folderBrowserTarget === 'open_existing'
              ? renderFolderBrowserWidget('open_existing')
              : `<button id="btn-browse-existing" class="pg-btn" type="button">${ICONS.folder} Browse Folders…</button>`
          }

          <details class="pg-details" style="padding:7px 10px;">
            <summary style="font-weight:500;font-size:11.5px;color:var(--pg-text-secondary);">Or paste a folder path</summary>
            <div class="pg-actions-row">
              <input id="unbound-existing-dir" class="pg-input mono" style="flex:1;" type="text" placeholder="e.g. ~/Documents/Apps/my-app" value="${escapeHtml(existingFolderDraft)}" />
              <button id="btn-open-existing-dir" class="pg-btn primary" type="button">Open</button>
            </div>
          </details>
        `
        }
      </div>
    </div>
  `;

  overlay.querySelectorAll('[data-welcome-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTab = (btn as HTMLElement).dataset.welcomeTab as 'create' | 'open' | 'clone';
      welcomeTab = nextTab;
      if (manualFolderOverlayMode !== null) {
        manualFolderOverlayMode =
          nextTab === 'open' ? 'choose' : nextTab === 'clone' ? 'clone' : 'create';
      }
      if (nextTab === 'open') {
        const startDir =
          existingFolderDraft.trim() ||
          (snapshot?.workspace ? snapshot.workspace.replace(/[\\/][^\\/]+$/, '') : '') ||
          suggestedParent ||
          undefined;
        void loadFolderBrowser(startDir, 'open_existing');
      } else {
        folderBrowserTarget = null;
        renderUnboundProjectOverlay();
      }
    });
  });

  const nameInp = document.getElementById('unbound-proj-name') as HTMLInputElement | null;
  const existInp = document.getElementById('unbound-existing-dir') as HTMLInputElement | null;
  const cloneInp = document.getElementById('unbound-clone-url') as HTMLInputElement | null;

  nameInp?.addEventListener('input', () => {
    newProjectNameDraft = nameInp.value;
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

  document.getElementById('btn-browse-existing')?.addEventListener('click', () => {
    const startDir =
      existingFolderDraft.trim() ||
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
    const startDir = newProjectParentDraft.trim() || suggestedParent || undefined;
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
    const projName = (nameInp?.value || newProjectNameDraft).trim();
    const parentDir = newProjectParentDraft.trim();
    if (!projName) {
      showToast('Enter a project name first (e.g. cozy-bakery).');
      nameInp?.focus();
      return;
    }
    if (!parentDir) {
      showToast('Choose where to save your project first.');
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
      newProjectNameDraft = '';
      manualFolderOverlayMode = null;
      folderBrowserTarget = null;
      applySnapshot(createdSnap, { allowWorkspaceSwitch: true });
      ensureSettingsDraft(true);
      showToast(
        canSendMessage()
          ? `Created ${formatDisplayProjectName(createdSnap.stack.projectName)}!`
          : `Created ${formatDisplayProjectName(createdSnap.stack.projectName)} — open ${createdSnap.workspace} as a Project in Antigravity to chat with the agent about it.`,
      );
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
    }
  });

  document.getElementById('btn-clone-repo')?.addEventListener('click', async () => {
    const repoUrl = (cloneInp?.value || cloneRepoUrlDraft).trim();
    const parentDir = newProjectParentDraft.trim();
    if (!repoUrl) {
      showToast('Paste a Git repository URL first (e.g. https://github.com/owner/repo).');
      cloneInp?.focus();
      return;
    }
    if (!parentDir) {
      showToast('Choose where to clone this repository first.');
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
          'Could not clone repository.';
        showToast(msg);
        return;
      }
      if (res.structuredContent) {
        const clonedSnap = res.structuredContent as unknown as PipeGravitySnapshot;
        cloneRepoUrlDraft = '';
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

function updatePublishButtonState() {
  if (!snapshot) return;
  const pubDot = $('publish-status-dot');
  const pubLabel = document.getElementById('publish-cta-label');
  const isRunActive = snapshot.currentRun?.status === 'running';
  const hasPreviewErr = capturedErrors.length > 0;
  const needsPreviewFirst =
    !snapshot.isPluginRepo && Boolean(snapshot.preview.devCommand) && !snapshot.preview.running;
  const lastRunFailed = snapshot.currentRun?.status === 'failed';
  const dirtyOrUnpushed =
    snapshot.git.isRepo && (snapshot.git.dirtyCount > 0 || snapshot.git.aheadCount > 0);
  const hasProdUrl = Boolean(snapshot.stack.prodUrl);

  pubDot.classList.toggle('error', !isRunActive && (hasPreviewErr || lastRunFailed));
  pubDot.classList.toggle('warn', isRunActive || (!hasPreviewErr && needsPreviewFirst));
  pubDot.classList.toggle(
    'live',
    !isRunActive &&
      !hasPreviewErr &&
      !needsPreviewFirst &&
      !lastRunFailed &&
      Boolean(snapshot.stack.prodUrl || snapshot.stack.stageUrl || snapshot.git.remoteUrl),
  );

  if (pubLabel) {
    pubLabel.textContent = hasProdUrl && dirtyOrUnpushed ? 'Republish' : 'Publish';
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

  $('env-warn-dot').style.display = !snapshot.envDoctor.healthy ? 'inline-block' : 'none';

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
  return `
    <div class="pg-console">
      <div class="pg-console-head">
        <span id="console-title">${escapeHtml(run.label)} · ${escapeHtml(run.status.toUpperCase())}</span>
        <div class="pg-actions-row">
          <span id="console-timer" class="pg-badge">${formatDuration((run.finishedAt || Date.now()) - run.startedAt)}</span>
          ${
            run.status === 'running'
              ? `<button id="btn-stop-run" class="pg-pill-btn danger-soft" type="button">Stop</button>`
              : ''
          }
          ${
            run.status === 'failed' && allowMsg
              ? `<button id="btn-send-failure" class="pg-pill-btn" type="button">${ICONS.sparkles} Fix</button>
                 <button id="btn-quiet-failure" class="pg-pill-btn primary" type="button" title="Fix quietly in background">${ICONS.zap}</button>`
              : ''
          }
          ${
            run.status !== 'running'
              ? `<button id="btn-hide-log" class="pg-pill-btn" type="button">Hide</button>`
              : ''
          }
        </div>
      </div>
      <pre id="console-pre" class="pg-console-pre">${escapeHtml(run.logTail || '')}</pre>
    </div>
  `;
}

function bindRunConsoleListeners(rootEl: HTMLElement) {
  rootEl.querySelector('#btn-stop-run')?.addEventListener('click', async () => {
    const res = await callAppTool('app_cancel_run');
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
  });
  rootEl.querySelector('#btn-hide-log')?.addEventListener('click', () => {
    forceExpandConsole = false;
    if (publishPopoverOpen) renderPublishPopover();
    if (activeDrawer === 'settings') renderSettingsDrawer();
  });

  const sendRunFailure = async (background: boolean) => {
    if (!snapshot?.currentRun) return;
    const r = snapshot.currentRun;
    const prompt = [
      `Step **${r.label}** (\`${r.command}\`) failed in \`${snapshot.workspace}\`. Please inspect the output below and fix the root cause:`,
      '',
      '```text',
      r.logTail.slice(-6000),
      '```',
    ].join('\n');
    await sendPromptToAgent(
      prompt,
      background ? 'Dispatched quiet background fix.' : 'Sent failure output to Antigravity chat.',
      { background },
    );
  };

  rootEl.querySelector('#btn-send-failure')?.addEventListener('click', () => {
    void sendRunFailure(false);
  });
  rootEl.querySelector('#btn-quiet-failure')?.addEventListener('click', () => {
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

  const { gates, stageUrl, prodUrl, ecosystem, baseBranch } = snapshot.stack;
  const g = snapshot.git;
  const run = snapshot.currentRun;
  const isRunning = run?.status === 'running';
  const allowMsg = canSendMessage();
  const hasPreviewErrors = capturedErrors.length > 0;
  const needsPreviewFirst =
    !snapshot.isPluginRepo && Boolean(snapshot.preview.devCommand) && !snapshot.preview.running;
  const releaseBlocked = hasPreviewErrors || needsPreviewFirst;
  const hasChecks = Boolean(gates.fullVerify || gates.fastCheck || gates.e2eTest);
  const primaryCheckStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
  const hasStage = Boolean(gates.deployStage || stageUrl);
  const hasProd = Boolean(gates.deployProd || prodUrl);
  const hasAnyCloud = hasStage || hasProd;
  const dirtyOrUnpushed = g.isRepo && (g.dirtyCount > 0 || g.aheadCount > 0);
  const onDefaultBranch =
    g.branch === g.defaultBranch || g.branch === 'main' || g.branch === 'master';
  const isRepublish = Boolean(prodUrl && dirtyOrUnpushed);

  const publishSteps = new Set([
    'fast_check',
    'full_verify',
    'e2e_test',
    'stage_e2e',
    'git_sync',
    'deploy_stage',
    'deploy_stage_fast',
    'deploy_prod',
    'rollback_prod',
  ]);
  const showPublishRunLog =
    Boolean(run) &&
    publishSteps.has(run?.step || '') &&
    (run?.status === 'running' || run?.status === 'failed' || forceExpandConsole);

  const checksPassed = Boolean(
    snapshot.steps.full_verify?.status === 'passed' ||
      snapshot.steps.fast_check?.status === 'passed',
  );
  const stagePassed = Boolean(snapshot.steps.deploy_stage?.status === 'passed');

  const statusLine = hasPreviewErrors
    ? `Fix ${capturedErrors.length} preview error${capturedErrors.length === 1 ? '' : 's'} before releasing`
    : needsPreviewFirst
      ? 'Start Live Preview & inspect changes before PR or deploy'
      : dirtyOrUnpushed
        ? `${g.dirtyCount > 0 ? `${g.dirtyCount} edited` : ''}${g.dirtyCount > 0 && g.aheadCount > 0 ? ' · ' : ''}${g.aheadCount > 0 ? `${g.aheadCount} unpushed` : ''} on ${g.branch}`
        : g.isRepo
          ? `Ready on branch ${g.branch}`
          : 'Ready in local workspace';

  pop.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:3px;">
      <div class="pg-card-head">
        <div style="display:flex;align-items:center;gap:7px;">
          <span class="pg-dot ${hasPreviewErrors ? 'error' : isRunning || needsPreviewFirst ? 'warn' : prodUrl || stageUrl || g.remoteUrl ? 'live' : ''}"></span>
          <strong style="font-size:15px;">${isRepublish ? 'Republish' : 'Publish'}</strong>
        </div>
        <button id="pub-open-cloud-settings" class="pg-pub-link-btn" type="button">${ICONS.settings} Manage</button>
      </div>
      <div class="pg-subtitle">${escapeHtml(statusLine)}</div>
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
          : `
      <div class="pg-pub-health-strip">
        <span style="display:inline-flex;align-items:center;gap:6px;font-weight:500;">${ICONS.shield}<span>${snapshot.preview.running ? 'Preview live & clean' : 'Ready'} · Secret-safe</span></span>
        ${ecosystem.cloud.providerLabel && hasAnyCloud ? `<span class="pg-badge success">${escapeHtml(ecosystem.cloud.providerLabel)}</span>` : ''}
      </div>`
    }

    ${
      hasChecks
        ? `
      <div class="pg-pub-stage">
        <div class="pg-pub-stage-head">
          <span class="pg-pub-stage-title">${ICONS.check}<span>Verify &amp; Test</span></span>
          <div class="pg-actions-row">
            ${
              renderStepPill('Checks', snapshot.steps.full_verify || snapshot.steps.fast_check) ||
              ''
            }
            ${renderStepPill('E2E', snapshot.steps.e2e_test) || ''}
          </div>
        </div>
        <div class="pg-actions-row">
          ${
            primaryCheckStep
              ? `<button class="pg-btn" data-run-step="${primaryCheckStep}" ${isRunning ? 'disabled' : ''} type="button">${ICONS.check} Run Checks</button>`
              : ''
          }
          ${
            gates.e2eTest
              ? `<button class="pg-btn" data-run-step="e2e_test" ${isRunning ? 'disabled' : ''} type="button">${ICONS.play} Playwright E2E</button>`
              : ''
          }
        </div>
      </div>`
        : ''
    }

    ${
      g.isRepo && !releaseBlocked
        ? `
      <div class="pg-pub-stage">
        <div class="pg-pub-stage-head">
          <span class="pg-pub-stage-title">${ICONS.github}<span>GitHub &amp; Upstream</span></span>
          <span class="pg-badge">${escapeHtml(g.branch)}</span>
        </div>
        ${
          g.remoteUrl
            ? `
          <div class="pg-actions-row">
            <button id="pub-toggle-pr" class="pg-btn ${!hasStage && !hasProd ? 'primary' : ''}" ${isRunning ? 'disabled' : ''} type="button">${ICONS.branch} PR to GitHub</button>
            ${
              dirtyOrUnpushed
                ? `<button id="pub-git-sync" class="pg-btn" ${isRunning ? 'disabled' : ''} type="button">Commit &amp; Push</button>`
                : ''
            }
            ${
              g.isFork
                ? `<button id="pub-sync-upstream" class="pg-btn" ${isRunning ? 'disabled' : ''} type="button">Sync Upstream</button>`
                : ''
            }
          </div>
          ${
            showPublishPrForm
              ? `
            <div class="pg-field-grid" style="padding-top:4px;">
              <div class="pg-subtitle">
                ${
                  onDefaultBranch
                    ? `Creates a safe feature branch off <code>${escapeHtml(g.branch)}</code> &amp; opens PR.`
                    : `Opens PR from <code>${escapeHtml(g.branch)}</code> → <code>${escapeHtml(baseBranch || g.defaultBranch)}</code>.`
                }
                ${
                  dirtyOrUnpushed
                    ? ` (${g.dirtyCount > 0 ? `${g.dirtyCount} edited` : ''}${g.dirtyCount > 0 && g.aheadCount > 0 ? ' · ' : ''}${g.aheadCount > 0 ? `${g.aheadCount} ahead` : ''})`
                    : ''
                }
              </div>
              <input id="pub-pr-title" class="pg-input" type="text" placeholder="Pull Request title" value="${escapeHtml(prTitleDraft)}" />
              <div class="pg-actions-row">
                <select id="pub-pr-mode" class="pg-input" style="flex:1;">
                  <option value="draft" ${prDraftMode ? 'selected' : ''}>Draft PR</option>
                  <option value="ready" ${!prDraftMode ? 'selected' : ''}>Ready PR</option>
                </select>
                ${
                  g.isFork
                    ? `<select id="pub-pr-target" class="pg-input" style="flex:1;">
                        <option value="upstream" ${prTargetRepoDraft === 'upstream' ? 'selected' : ''}>Upstream</option>
                        <option value="origin" ${prTargetRepoDraft === 'origin' ? 'selected' : ''}>My Fork</option>
                      </select>`
                    : ''
                }
              </div>
              <div class="pg-actions-row">
                <button id="pub-submit-pr" class="pg-btn primary" ${!g.ghAuthenticated || isRunning || prSubmitInFlight ? 'disabled' : ''} type="button">
                  ${prSubmitInFlight ? 'Opening PR…' : prDraftMode ? 'Open Draft PR' : 'Open Pull Request'}
                </button>
                <button id="pub-cancel-pr" class="pg-btn" ${prSubmitInFlight ? 'disabled' : ''} type="button">Cancel</button>
              </div>
              ${!g.ghAuthenticated ? `<div class="pg-subtitle">Sign in via GitHub CLI (<code>gh auth login</code>) in Settings → GitHub first.</div>` : ''}
            </div>`
              : ''
          }`
            : `
          <div class="pg-actions-row">
            <button id="pub-go-github-sync" class="pg-btn" type="button">${ICONS.github} Connect GitHub →</button>
          </div>`
        }
      </div>`
        : ''
    }

    ${
      hasStage && !releaseBlocked
        ? `
      <div class="pg-pub-stage">
        <div class="pg-pub-stage-head">
          <span class="pg-pub-stage-title">${ICONS.cloud}<span>Staging</span></span>
          ${renderStepPill('Stage', snapshot.steps.deploy_stage) || ''}
        </div>
        ${
          stageUrl
            ? `
          <div class="pg-pub-url-group">
            <div class="pg-pub-url-row" style="padding:7px 10px;">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1;">
                <span class="pg-icon-inline">${ICONS.globe}</span>
                <strong style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(stageUrl)}">${escapeHtml(formatDisplayHost(stageUrl))}</strong>
              </div>
              <div class="pg-actions-row" style="flex-shrink:0;">
                <button class="pg-header-icon-btn" data-copy-url="${escapeHtml(stageUrl)}" type="button" title="Copy Staging URL">${ICONS.copy}</button>
                <button class="pg-header-icon-btn" data-open-url="${escapeHtml(stageUrl)}" type="button" title="Open Staging">${ICONS.external}</button>
              </div>
            </div>
          </div>`
            : ''
        }
        <div class="pg-actions-row">
          ${
            gates.deployStage
              ? `<button class="pg-btn ${!hasProd ? 'primary' : ''}" data-run-step="deploy_stage" ${isRunning ? 'disabled' : ''} type="button">Deploy to Stage</button>`
              : ''
          }
          ${
            gates.stageE2e
              ? `<button class="pg-btn" data-run-step="stage_e2e" ${isRunning ? 'disabled' : ''} type="button">${ICONS.play} Stage E2E</button>`
              : ''
          }
        </div>
      </div>`
        : ''
    }

    ${
      hasProd && !releaseBlocked
        ? `
      <div class="pg-pub-stage">
        <div class="pg-pub-stage-head">
          <span class="pg-pub-stage-title">${ICONS.globe}<span>Production</span></span>
          ${renderStepPill('Prod', snapshot.steps.deploy_prod) || ''}
        </div>
        ${
          prodUrl
            ? `
          <div class="pg-pub-url-group">
            <div class="pg-pub-url-row" style="padding:7px 10px;">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1;">
                <span class="pg-icon-inline">${ICONS.globe}</span>
                <strong style="font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(prodUrl)}">${escapeHtml(formatDisplayHost(prodUrl))}</strong>
              </div>
              <div class="pg-actions-row" style="flex-shrink:0;">
                <button class="pg-header-icon-btn" data-copy-url="${escapeHtml(prodUrl)}" type="button" title="Copy Production URL">${ICONS.copy}</button>
                <button class="pg-header-icon-btn" data-open-url="${escapeHtml(prodUrl)}" type="button" title="Open Production">${ICONS.external}</button>
              </div>
            </div>
          </div>`
            : ''
        }
        ${
          pendingProdAction
            ? `
          <div class="pg-confirm-box">
            <span>Confirm <strong>${pendingProdAction === 'deploy_prod' ? 'Promote to Production' : 'Rollback Production'}</strong>?</span>
            ${
              pendingProdAction === 'deploy_prod'
                ? `<div class="pg-subtitle">
                     Preview ${snapshot.preview.running ? '✓' : '○'}
                     ${hasChecks ? ` · Checks ${checksPassed ? '✓' : '○'}` : ''}
                     ${hasStage ? ` · Stage ${stagePassed ? '✓' : '○'}` : ''}
                   </div>`
                : ''
            }
            <div class="pg-actions-row">
              <button id="btn-confirm-prod" class="pg-btn danger" type="button">Confirm</button>
              <button id="btn-cancel-prod" class="pg-btn" type="button">Cancel</button>
            </div>
          </div>`
            : `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            ${
              gates.deployProd
                ? `<button id="btn-req-prod" class="pg-pub-cta-pill" style="height:32px;padding:0 14px;" ${isRunning ? 'disabled' : ''} type="button">Promote to Production</button>`
                : `<button id="pub-set-url-link" class="pg-pub-link-btn" type="button">Configure deploy command →</button>`
            }
            ${
              gates.rollbackProd
                ? `<button id="btn-req-rollback" class="pg-pub-link-btn" style="color:var(--pg-danger);" ${isRunning ? 'disabled' : ''} type="button">Rollback Production</button>`
                : ''
            }
          </div>`
        }
      </div>`
        : ''
    }

    ${showPublishRunLog && run ? renderRunConsoleBlock(run) : ''}

    ${
      !hasAnyCloud
        ? `
      <details class="pg-details" ${!g.isRepo ? 'open' : ''}>
        <summary>+ Connect Cloud Hosting (Firebase / Cloud Run)</summary>
        ${renderCompactCloudIdentityPicker(snapshot.stack.cloud)}
        <div class="pg-pub-url-group" style="margin-top:6px;">
          <div class="pg-pub-url-row" style="padding:8px 10px;">
            <div>
              <strong style="font-size:12px;">Firebase Hosting</strong>
              <div class="pg-subtitle">Preview channels &amp; CDN</div>
            </div>
            <button id="pub-setup-firebase" class="pg-btn primary" type="button">${ICONS.sparkles} Connect</button>
          </div>
          <div class="pg-pub-url-row" style="padding:8px 10px;">
            <div>
              <strong style="font-size:12px;">Google Cloud Run</strong>
              <div class="pg-subtitle">Full-stack apps &amp; APIs</div>
            </div>
            <button id="pub-setup-cloudrun" class="pg-btn primary" type="button">${ICONS.sparkles} Connect</button>
          </div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:6px;">
          <button id="pub-setup-custom" class="pg-pub-link-btn" type="button">Custom deploy command →</button>
        </div>
      </details>`
        : ''
    }
  `;

  if (showPublishRunLog && run) {
    bindRunConsoleListeners(pop);
  }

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
    openDrawer('settings', hasAnyCloud ? 'cloud' : 'github');
  });
  pop.querySelector('#pub-set-url-link')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    openDrawer('settings', 'cloud');
  });
  pop.querySelector('#pub-setup-custom')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    openDrawer('settings', 'cloud');
  });
  pop.querySelector('#pub-go-github-sync')?.addEventListener('click', () => {
    setPublishPopoverOpen(false);
    openDrawer('settings', 'github');
  });

  pop.querySelector('#pub-toggle-pr')?.addEventListener('click', () => {
    showPublishPrForm = !showPublishPrForm;
    renderPublishPopover();
  });
  pop.querySelector('#pub-cancel-pr')?.addEventListener('click', () => {
    showPublishPrForm = false;
    renderPublishPopover();
  });
  const pubPrTitleInp = pop.querySelector('#pub-pr-title') as HTMLInputElement | null;
  pubPrTitleInp?.addEventListener('input', () => {
    prTitleDraft = pubPrTitleInp.value;
  });
  const pubPrModeSel = pop.querySelector('#pub-pr-mode') as HTMLSelectElement | null;
  pubPrModeSel?.addEventListener('change', () => {
    prDraftMode = pubPrModeSel.value !== 'ready';
    renderPublishPopover();
  });
  const pubPrTargetSel = pop.querySelector('#pub-pr-target') as HTMLSelectElement | null;
  pubPrTargetSel?.addEventListener('change', () => {
    prTargetRepoDraft = pubPrTargetSel.value === 'origin' ? 'origin' : 'upstream';
  });
  pop.querySelector('#pub-submit-pr')?.addEventListener('click', async () => {
    if (prSubmitInFlight) return;
    prSubmitInFlight = true;
    const capturedTitle = (pubPrTitleInp?.value || prTitleDraft || '').trim();
    prTitleDraft = capturedTitle;
    renderPublishPopover();
    try {
      const res = await callAppTool('app_create_pr', {
        draft: prDraftMode,
        targetRepo: g.isFork ? prTargetRepoDraft : 'origin',
        prTitle: capturedTitle || undefined,
      });
      const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
      const prRes = nextSnap?.draftPrResult;
      if (prRes?.ok && prRes.prUrl) {
        showPublishPrForm = false;
        prTitleDraft = '';
        if (nextSnap) applySnapshot(nextSnap);
        showToast(prRes.existing ? `Updated existing PR: ${prRes.prUrl}` : `PR opened: ${prRes.prUrl}`);
        void openUrlOrPane(prRes.prUrl);
      } else {
        if (nextSnap) applySnapshot(nextSnap);
        showToast(prRes?.error || 'Could not create Pull Request.');
      }
    } finally {
      prSubmitInFlight = false;
      if (publishPopoverOpen) renderPublishPopover();
    }
  });
  pop.querySelector('#pub-git-sync')?.addEventListener('click', () => {
    void triggerStep('git_sync', false, '');
  });
  pop.querySelector('#pub-sync-upstream')?.addEventListener('click', async () => {
    const res = await callAppTool('app_github_collab', { action: 'sync_upstream' });
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
    if (nextSnap) applySnapshot(nextSnap);
    const cr = nextSnap?.collabResult;
    showToast(cr?.ok ? cr.message || 'Synced with upstream.' : cr?.error || 'Sync failed.');
  });

  if (!hasAnyCloud) {
    pop.querySelector('#pub-cloud-open-settings')?.addEventListener('click', () => {
      setPublishPopoverOpen(false);
      openDrawer('settings', 'cloud');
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
    pendingProdAction = 'deploy_prod';
    renderPublishPopover();
  });
  pop.querySelector('#btn-req-rollback')?.addEventListener('click', () => {
    pendingProdAction = 'rollback_prod';
    renderPublishPopover();
  });
  pop.querySelector('#btn-cancel-prod')?.addEventListener('click', () => {
    pendingProdAction = null;
    renderPublishPopover();
  });
  pop.querySelector('#btn-confirm-prod')?.addEventListener('click', () => {
    const act = pendingProdAction;
    pendingProdAction = null;
    if (act) void triggerStep(act, true);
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
    if (activeDrawer === 'history') void refreshCheckpoints();
  });

  document.getElementById(`${prefixId}-btn-ask-git`)?.addEventListener('click', () => {
    const prompt = `Please initialize Git version history, verify a safe .gitignore, check my Git author name/email, and help connect GitHub for \`${snapshot?.workspace || 'this project'}\`.`;
    void sendPromptToAgent(prompt, 'Asked agent to set up Git & GitHub.');
  });
}

async function triggerStep(step: string, confirmProd: boolean, commitMessage?: string) {
  forceExpandConsole = true;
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

async function refreshCheckpoints() {
  const res = await callAppTool('app_list_checkpoints', { limit: 15 });
  const data = res.structuredContent as { checkpoints?: CheckpointCommit[] } | undefined;
  if (data?.checkpoints) {
    checkpoints = data.checkpoints;
    if (activeDrawer === 'history') renderHistoryDrawer();
  }
}

/* Streamlined Collapsible History Drawer */
function renderHistoryDrawer() {
  if (!snapshot) return;
  const body = $('drawer-history-body');

  body.innerHTML = `
    ${renderGitInitOrIdentityBlock('hist')}

    <div class="pg-subcard">
      <div class="pg-actions-row">
        <input id="cp-msg-input" class="pg-input" style="flex:1;" type="text" placeholder="Snapshot label (e.g. working hero)..." />
        <button id="btn-save-cp" class="pg-btn primary" ${!snapshot.git.isRepo ? 'disabled' : ''} type="button">Save</button>
      </div>
      ${
        snapshot.git.changedFiles.length > 0
          ? `<details class="pg-details" style="padding:6px 9px;">
               <summary>${snapshot.git.changedFiles.length} uncommitted file${snapshot.git.changedFiles.length === 1 ? '' : 's'}</summary>
               <div class="pg-actions-row">
                 ${snapshot.git.changedFiles
                   .slice(0, 12)
                   .map(
                     (f) =>
                       `<button class="pg-file-chip" data-file-uri="${escapeHtml(f.fileUri)}" type="button">${escapeHtml(f.status)} ${escapeHtml(f.file)}</button>`,
                   )
                   .join('')}
               </div>
             </details>`
          : ''
      }
    </div>

    ${
      checkpoints.length === 0 && snapshot.git.isRepo
        ? `<div class="pg-subtitle">No snapshots yet — save your first checkpoint above.</div>`
        : ''
    }

    ${checkpoints
      .map((cp) => {
        const isPending = Boolean(pendingRestore && pendingRestore.hash === cp.hash);
        return `
      <details class="pg-history-item" ${isPending ? 'open' : ''}>
        <summary>
          <span class="pg-history-summary-main">
            <span class="pg-badge">${escapeHtml(cp.shortHash)}</span>
            <span class="pg-history-subject" title="${escapeHtml(cp.subject)}">${escapeHtml(cp.subject)}</span>
          </span>
          <span class="pg-history-time">${escapeHtml(cp.relativeTime)}</span>
        </summary>
        <div class="pg-history-body">
          ${
            cp.fileItems.length > 0
              ? `<div class="pg-actions-row">
                  ${cp.fileItems
                    .slice(0, 6)
                    .map(
                      (fi) =>
                        `<button class="pg-file-chip" data-file-uri="${escapeHtml(fi.fileUri)}" type="button">${escapeHtml(fi.file)}</button>`,
                    )
                    .join('')}
                </div>`
              : `<div class="pg-subtitle">Saved by ${escapeHtml(cp.author)}</div>`
          }
          ${
            isPending && pendingRestore
              ? `<div class="pg-confirm-box">
                  <span>${pendingRestore.mode === 'restore' ? 'Restore files to' : 'Undo commit'} <strong>${escapeHtml(cp.shortHash)}</strong>?</span>
                  <div class="pg-actions-row">
                    <button class="pg-btn danger" data-confirm-restore="${escapeHtml(cp.hash)}" data-mode="${pendingRestore.mode}" type="button">Confirm</button>
                    <button class="pg-btn" id="btn-cancel-restore" type="button">Cancel</button>
                  </div>
                </div>`
              : `<div class="pg-actions-row">
                  <button class="pg-btn" data-req-restore="${escapeHtml(cp.hash)}" data-mode="restore" type="button">Restore Snapshot</button>
                  <button class="pg-btn" data-req-restore="${escapeHtml(cp.hash)}" data-mode="revert" type="button">Undo Commit</button>
                </div>`
          }
        </div>
      </details>
    `;
      })
      .join('')}
  `;

  bindGitInitBlock('hist');

  document.getElementById('btn-save-cp')?.addEventListener('click', async () => {
    const inp = document.getElementById('cp-msg-input') as HTMLInputElement | null;
    const res = await callAppTool('app_save_checkpoint', { message: inp?.value || '' });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    const cpRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)
      ?.checkpointResult;
    showToast(cpRes?.ok ? `Saved checkpoint ${cpRes.shortHash}` : cpRes?.error || 'Failed');
    await refreshCheckpoints();
  });

  body.querySelectorAll('[data-file-uri]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const uri = (btn as HTMLElement).dataset.fileUri || '';
      void openWorkspaceFile(uri);
    });
  });

  body.querySelectorAll('[data-req-restore]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hash = (btn as HTMLElement).dataset.reqRestore || '';
      const mode = ((btn as HTMLElement).dataset.mode || 'restore') as 'restore' | 'revert';
      pendingRestore = { hash, mode };
      renderHistoryDrawer();
    });
  });

  document.getElementById('btn-cancel-restore')?.addEventListener('click', () => {
    pendingRestore = null;
    renderHistoryDrawer();
  });

  body.querySelectorAll('[data-confirm-restore]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const hash = (btn as HTMLElement).dataset.confirmRestore || '';
      const mode = ((btn as HTMLElement).dataset.mode || 'restore') as 'restore' | 'revert';
      pendingRestore = null;
      const res = await callAppTool('app_restore_checkpoint', {
        commitHash: hash,
        mode,
        confirmed: true,
      });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
      showToast(res.isError ? 'Restore failed.' : 'Restored checkpoint.');
      await refreshCheckpoints();
    });
  });
}

function refreshActiveCloudViews() {
  if (activeDrawer === 'settings' && settingsScope === 'cloud') {
    renderSettingsDrawer();
  }
  if (publishPopoverOpen) {
    renderPublishPopover();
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
    refreshActiveCloudViews();
  }
}

async function loadCloudProjects(account: string, force = false) {
  const clean = String(account || '').trim();
  if (!clean) return;
  if (cloudProjectsLoading) return;
  if (cloudProjectsByAccount[clean] && !force) return;
  cloudProjectsLoading = true;
  cloudAuthError = '';
  cloudReauthRequired = false;
  refreshActiveCloudViews();
  try {
    const res = await callAppTool('app_cloud_auth', { action: 'list_projects', account: clean });
    const data = (res.structuredContent as { cloudAuthResult?: CloudAuthResult } | undefined)
      ?.cloudAuthResult;
    if (data) {
      cloudGcloudInstalled = data.gcloudInstalled !== false;
      if (data.ok) {
        cloudProjectsByAccount[clean] = Array.isArray(data.projects) ? data.projects : [];
        cloudReauthRequired = false;
        cloudAuthError = '';
      } else {
        cloudReauthRequired = Boolean(data.reauthRequired);
        cloudAuthError = data.error || `Could not list GCP projects for ${clean}.`;
      }
    }
  } catch {
    cloudAuthError = `Could not list GCP projects for ${clean}.`;
  } finally {
    cloudProjectsLoading = false;
    refreshActiveCloudViews();
  }
}

async function applyCompletedCloudLoginResult(data: CloudAuthResult, fallbackAccount = '') {
  cloudGcloudInstalled = data.gcloudInstalled !== false;
  if (Array.isArray(data.accounts)) {
    cloudAccounts = data.accounts;
    cloudAccountsLoaded = true;
  }
  if (data.status === 'cancelled') {
    cloudAuthError = '';
    showToast('Cancelled Google Cloud sign-in.');
    return;
  }
  if (data.ok) {
    const signedIn = data.signedInAccount || data.account || fallbackAccount;
    const d = ensureSettingsDraft();
    const projects = Array.isArray(data.projects) ? data.projects : [];
    if (signedIn && Array.isArray(data.projects)) {
      cloudProjectsByAccount[signedIn] = projects;
    }
    let nextProjId = d?.gcpProjectId || '';
    if (!nextProjId && projects.length === 1) {
      nextProjId = projects[0].projectId;
    }
    if (d && signedIn) {
      d.gcpAccount = signedIn;
      d.gcpProjectId = nextProjId;
    }
    cloudReauthRequired = Boolean(data.reauthRequired);
    cloudAuthError = data.projectsError || '';
    if (signedIn) {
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
  cloudAuthError = '';
  refreshActiveCloudViews();
  try {
    await callAppTool('app_cloud_auth', { action: 'cancel_login' });
  } catch {
    // ignore transport hiccup on cancel
  }
  showToast('Cancelled Google Cloud sign-in.');
}

async function triggerCloudLogin(account = '') {
  if (cloudLoginInFlight) return;
  const myToken = ++cloudLoginPollToken;
  cloudLoginInFlight = true;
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

    if (data.status !== 'pending') {
      await applyCompletedCloudLoginResult(data, account);
      return;
    }

    const loginId = data.loginId || '';
    showToast(
      data.message ||
        'Complete Google sign-in in your browser — PipeGravity will connect automatically.',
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
  refreshActiveCloudViews();
}

function buildCloudSetupPrompt(provider: 'firebase' | 'cloudrun'): string {
  const ws = snapshot?.workspace || '';
  const d = ensureSettingsDraft();
  const acct = (d?.gcpAccount ?? snapshot?.stack.cloud?.gcpAccount ?? '').trim();
  const proj = (d?.gcpProjectId ?? snapshot?.stack.cloud?.gcpProjectId ?? '').trim();
  const reg = (d?.gcpRegion ?? snapshot?.stack.cloud?.gcpRegion ?? '').trim();
  const providerDesc =
    provider === 'firebase'
      ? 'Firebase Hosting (or Firebase App Hosting if SSR) with preview channels and live deployment'
      : 'Google Cloud Run deployment (staging preview + production)';

  if (acct || proj || reg) {
    const parts: string[] = [];
    if (acct) parts.push(`--account=${acct}`);
    if (proj) parts.push(`--project=${proj}`);
    if (reg) parts.push(`--region=${reg}`);
    return (
      `Please help me set up ${providerDesc} for \`${ws}\` using ONLY these workspace-scoped Google Cloud targets: ${parts.join(', ')}. ` +
      `IMPORTANT: NEVER run \`gcloud config set account\` or \`gcloud config set project\` globally—always pass explicit \`--account\` / \`--project\` / \`--region\` flags (or per-command \`CLOUDSDK_*\` env vars) so other open workspaces stay isolated. ` +
      `Then wire the deploy commands, URLs, and \`cloud\` settings (\`gcpAccount\`, \`gcpProjectId\`, \`gcpRegion\`) into PipeGravity via \`configure_pipegravity\`.`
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
  const summary = acct && proj ? `${acct} · ${proj}` : acct ? `${acct} (no project yet)` : 'No Google Cloud account linked yet';

  return `
    <div class="pg-pub-url-row" style="margin-top:8px;padding:7px 10px;background:var(--pg-bg-elevated);border-radius:8px;">
      <div style="min-width:0;">
        <div class="pg-subtitle" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escapeHtml(summary)}">
          ${acct ? `<strong>Cloud:</strong> ${escapeHtml(summary)}` : escapeHtml(summary)}
        </div>
      </div>
      <button id="pub-cloud-open-settings" class="pg-pub-link-btn" style="font-size:11.5px;white-space:nowrap;" type="button">
        ${acct ? 'Change →' : 'Connect Account →'}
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
  if (gcpProj !== null) settingsDraft.gcpProjectId = gcpProj;
  const gcpReg = readInput('set-gcp-region');
  if (gcpReg !== null) settingsDraft.gcpRegion = gcpReg;
  const stgCmd = readInput('set-g-stage');
  if (stgCmd !== null) settingsDraft.deployStage = stgCmd;
  const prdCmd = readInput('set-g-prod');
  if (prdCmd !== null) settingsDraft.deployProd = prdCmd;
  const rbCmd = readInput('set-g-rollback');
  if (rbCmd !== null) settingsDraft.rollbackProd = rbCmd;
}

/* Streamlined 5-Scope Settings Sidebar (Project · GitHub · Checks · Cloud · About) */
function renderSettingsDrawer() {
  if (!snapshot) return;
  const s = snapshot.stack;
  const g = snapshot.git;
  const ed = snapshot.envDoctor;
  const ospec = snapshot.openspec;
  const run = snapshot.currentRun;
  const isRunning = run?.status === 'running';
  const allowMsg = canSendMessage();
  const body = $('drawer-settings-body');
  const repoUrl = snapshot.upstreamRepoUrl || 'https://github.com/rbaccaro/pipegravity';
  const draft = ensureSettingsDraft()!;

  if (!publishRepoNameDraft) {
    publishRepoNameDraft = s.projectName;
  }

  (['project', 'github', 'checks', 'cloud', 'about'] as const).forEach((sc) => {
    const btn = document.getElementById(`scope-tab-${sc}`);
    if (btn) {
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

  /* ---------------- SCOPE 1: PROJECT (Folder, Preview Server, .env, Auto-Heal) ---------------- */
  if (settingsScope === 'project') {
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
          <span class="pg-badge">${escapeHtml(s.framework)}</span>
        </div>
        <div class="pg-actions-row">
          <button id="pop-btn-change-folder" class="pg-btn ${snapshot.isPluginRepo ? 'primary' : ''}" type="button">${ICONS.folder} Change Folder…</button>
          <button id="pop-btn-new-project" class="pg-btn" type="button">${ICONS.plus} New Project</button>
          ${s.hasConfigFile && s.configFileUri ? `<button id="btn-open-config-file" class="pg-file-chip" type="button">.pipegravity.json ↗</button>` : ''}
        </div>
      </div>

      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Preview Server</strong>
          <span class="pg-badge ${snapshot.preview.running ? 'success' : ''}">
            ${snapshot.isPluginRepo && !snapshot.preview.devCommand ? 'Plugin Repo' : snapshot.preview.running ? `Live · :${snapshot.preview.devPort}` : 'Stopped'}
          </span>
        </div>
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
        <details class="pg-details" style="margin-top:2px;">
          <summary>Edit Server &amp; Folder Path</summary>
          <div class="pg-field-grid">
            <label class="pg-field-label">Project Folder Path
              <input id="set-workspace" class="pg-input mono" type="text" value="${escapeHtml(draft.workspace)}" />
            </label>
            <label class="pg-field-label">Project Name
              <input id="set-project" class="pg-input" type="text" value="${escapeHtml(draft.projectName)}" />
            </label>
            <label class="pg-field-label">Preview Command
              <input id="set-dev-cmd" class="pg-input mono" type="text" value="${escapeHtml(draft.devCommand)}" />
            </label>
            <label class="pg-field-label">Preview Port
              <input id="set-dev-port" class="pg-input mono" type="number" value="${draft.devPort}" />
            </label>
          </div>
          <div class="pg-actions-row" style="margin-top:8px;">
            <button id="btn-save-settings" class="pg-btn primary" type="button">Save</button>
            <button id="btn-export-config" class="pg-btn" type="button">Export JSON</button>
            <button id="btn-reset-settings" class="pg-btn" ${!snapshot.hasLocalOverrides ? 'disabled' : ''} type="button">Reset</button>
          </div>
        </details>
      </div>

      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Environment (.env)</strong>
          <span class="pg-badge ${ed.healthy ? 'success' : 'warning'}">
            ${
              ed.hasExample
                ? `${ed.configuredCount}/${ed.requiredCount} Ready`
                : ed.envFilesFound.length > 0
                  ? `${ed.detectedKeyCount ?? ed.setCount ?? 0} Key${(ed.detectedKeyCount ?? ed.setCount ?? 0) === 1 ? '' : 's'} in .env`
                  : 'None needed'
            }
          </span>
        </div>
        <div class="pg-subtitle">
          ${
            ed.hasExample
              ? `Names-only check (${escapeHtml(ed.exampleFile || '.env.example')}${ed.envFilesFound.length > 0 ? ` vs ${escapeHtml(ed.envFilesFound.join(', '))}` : ''})${
                  (ed.optionalEmptyKeys?.length || 0) > 0
                    ? ` · ${ed.setCount ?? 0} set, ${ed.optionalEmptyKeys!.length} optional blank`
                    : ''
                }.`
              : ed.envFilesFound.length > 0
                ? `Found ${escapeHtml(ed.envFilesFound.join(', '))} (names only — zero secret reads).`
                : 'No .env or .env.example in this project (zero secret reads).'
          }
        </div>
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
              ? `<button id="btn-init-env" class="pg-btn primary" type="button">Create .env</button>`
              : ed.hasExample && ed.missingKeys.length > 0
                ? `<button id="btn-init-env" class="pg-btn primary" type="button">Sync ${ed.missingKeys.length} Key(s)</button>`
                : !ed.hasExample && ed.envFilesFound.length > 0
                  ? `<button id="btn-init-env" class="pg-btn" type="button">Generate .env.example</button>`
                  : !ed.hasExample && ed.envFilesFound.length === 0
                    ? `<button id="btn-init-env" class="pg-btn" type="button">+ Create .env</button>`
                    : ''
          }
          <button id="btn-refresh-env" class="pg-btn" type="button">Re-Scan</button>
          ${ed.primaryEnvFileUri ? `<button id="btn-open-env-file" class="pg-file-chip" type="button">.env ↗</button>` : ''}
          ${ed.exampleFileUri ? `<button id="btn-open-env-example" class="pg-file-chip" type="button">.env.example ↗</button>` : ''}
        </div>
      </div>

      <div class="pg-subcard">
        <div class="pg-switch-row">
          <div>
            <strong style="font-size:12.5px;">Quiet Background Auto-Heal</strong>
            <div class="pg-subtitle">Fix new runtime or check errors quietly in background.</div>
          </div>
          <input id="toggle-auto-heal" class="pg-toggle-input" type="checkbox" ${snapshot.autoHeal ? 'checked' : ''} aria-label="Quiet Background Auto-Heal" />
        </div>
      </div>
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
    document.getElementById('btn-open-config-file')?.addEventListener('click', () => {
      if (s.configFileUri) void openWorkspaceFile(s.configFileUri);
    });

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

    const autoHealToggle = document.getElementById('toggle-auto-heal') as HTMLInputElement | null;
    autoHealToggle?.addEventListener('change', async () => {
      const enabled = Boolean(autoHealToggle.checked);
      const res = await callAppTool('app_save_settings', { autoHeal: enabled });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
      showToast(enabled ? 'Auto-Heal enabled.' : 'Auto-Heal turned off.');
    });
    return;
  }

  /* ---------------- SCOPE 2: GITHUB (Branches, Save & Sync, Repo, PRs, Forks) ---------------- */
  if (settingsScope === 'github') {
    const onDefaultBranch =
      g.branch === g.defaultBranch || g.branch === 'main' || g.branch === 'master';
    const showGitRun =
      Boolean(run) &&
      run?.step === 'git_sync' &&
      (run.status === 'running' || run.status === 'failed' || forceExpandConsole);

    body.innerHTML = `
      ${renderGitInitOrIdentityBlock('ghscope')}

      ${
        g.isRepo
          ? `
        <div class="pg-subcard">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">GitHub Account &amp; Remote</strong>
            ${
              g.ghAuthenticated
                ? `<span class="pg-badge success">@${escapeHtml(s.githubAccount || g.ghLogin || 'connected')}</span>`
                : `<span class="pg-badge">${g.remoteUrl ? 'Remote linked' : 'Local only'}</span>`
            }
          </div>
          ${
            g.ghAuthenticated && ((g.ghAccounts && g.ghAccounts.length > 0) || draft.githubAccount)
              ? `<label class="pg-field-label" style="margin-bottom:6px;">Workspace GitHub Account
                  <select id="set-gh-account" class="pg-input mono" style="height:28px;font-size:11.5px;" title="Auto-saves for this workspace only — never changes global gh auth">
                    <option value="">Default active gh (@${escapeHtml(g.ghLogin || 'auto')})</option>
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
                </label>`
              : ''
          }
          ${
            g.remoteUrl
              ? `<div class="pg-kv-row">
                   <span>Origin</span>
                   <strong class="mono" title="${escapeHtml(g.remoteUrl)}">${escapeHtml(formatDisplayHost(g.remoteUrl).replace(/\.git$/i, ''))}</strong>
                 </div>`
              : `<div class="pg-subtitle">Not connected to a remote repository yet.</div>`
          }
          <div class="pg-actions-row">
            ${
              !g.remoteUrl
                ? `
                  <button id="btn-toggle-remote-url" class="pg-btn primary" type="button">${ICONS.branch} Connect Git URL</button>
                  <button id="btn-toggle-publish" class="pg-btn" type="button">${ICONS.github} Create GitHub Repo</button>
                `
                : `
                  <button id="btn-toggle-pr" class="pg-btn primary" type="button">${ICONS.branch} Pull Request</button>
                  ${
                    g.isFork
                      ? `<button id="btn-sync-upstream" class="pg-btn" ${isRunning ? 'disabled' : ''} type="button">Sync Upstream</button>`
                      : `<button id="btn-fork-repo" class="pg-btn" type="button">Fork</button>`
                  }
                  <button id="btn-toggle-remote-url" class="pg-btn" type="button">Change URL</button>
                  <button id="btn-req-disconnect-remote" class="pg-btn" type="button">Disconnect</button>
                `
            }
            ${
              !g.ghAuthenticated && allowMsg
                ? `<button id="btn-ask-gh-auth" class="pg-btn" type="button">${ICONS.sparkles} Sign In</button>`
                : ''
            }
            ${
              mergeConflictHint && allowMsg
                ? `<button id="btn-ask-merge-help" class="pg-btn primary" type="button">${ICONS.sparkles} Resolve Merge</button>`
                : ''
            }
          </div>

          ${
            confirmDisconnectRemote && g.remoteUrl
              ? `<div class="pg-confirm-box">
                   <span>Disconnect <strong>origin</strong> remote? Local files &amp; commits stay safe.</span>
                   <div class="pg-actions-row">
                     <button id="btn-confirm-disconnect-remote" class="pg-btn danger" type="button">Disconnect</button>
                     <button id="btn-cancel-disconnect-remote" class="pg-btn" type="button">Cancel</button>
                   </div>
                 </div>`
              : ''
          }

          ${
            showRemoteForm
              ? `
            <div class="pg-field-grid" style="padding-top:4px;">
              <label class="pg-field-label">Git Remote URL (origin)
                <input id="remote-url-input" class="pg-input mono" type="text" placeholder="https://github.com/owner/repo or owner/repo" value="${escapeHtml(remoteUrlDraft || g.remoteUrl)}" />
              </label>
              <div class="pg-actions-row">
                <button id="btn-save-remote-url" class="pg-btn primary" ${isRunning ? 'disabled' : ''} type="button">${g.remoteUrl ? 'Update Remote' : 'Connect Remote'}</button>
                <button id="btn-cancel-remote-url" class="pg-btn" type="button">Cancel</button>
              </div>
            </div>`
              : ''
          }

          ${
            showPublishForm && !g.remoteUrl
              ? `
            <div class="pg-field-grid" style="padding-top:4px;">
              <label class="pg-field-label">Repository Name
                <input id="pub-repo-name" class="pg-input mono" type="text" value="${escapeHtml(publishRepoNameDraft)}" />
              </label>
              <label class="pg-field-label">Visibility
                <select id="pub-repo-vis" class="pg-input">
                  <option value="private" ${publishVisibilityDraft === 'private' ? 'selected' : ''}>Private</option>
                  <option value="public" ${publishVisibilityDraft === 'public' ? 'selected' : ''}>Public</option>
                </select>
              </label>
              <button id="btn-confirm-publish" class="pg-btn primary" ${!g.ghAuthenticated || isRunning ? 'disabled' : ''} type="button">Create Repo &amp; Push</button>
            </div>`
              : ''
          }

          ${
            showPrForm && g.remoteUrl
              ? `
            <div class="pg-field-grid" style="padding-top:4px;">
              <div class="pg-subtitle">
                ${
                  onDefaultBranch
                    ? `Creates a safe feature branch off <code>${escapeHtml(g.branch)}</code>.`
                    : `PR from <code>${escapeHtml(g.branch)}</code> → <code>${escapeHtml(s.baseBranch || g.defaultBranch)}</code>.`
                }
              </div>
              <input id="pr-title-input" class="pg-input" type="text" placeholder="Pull Request title" value="${escapeHtml(prTitleDraft)}" />
              <input id="pr-branch-input" class="pg-input mono" type="text" placeholder="${onDefaultBranch ? 'Branch (auto: feat/...)' : escapeHtml(g.branch)}" value="${escapeHtml(prBranchDraft)}" />
              <div class="pg-actions-row">
                <select id="pr-mode-select" class="pg-input" style="flex:1;">
                  <option value="draft" ${prDraftMode ? 'selected' : ''}>Draft PR</option>
                  <option value="ready" ${!prDraftMode ? 'selected' : ''}>Ready PR</option>
                </select>
                ${
                  g.isFork
                    ? `<select id="pr-target-select" class="pg-input" style="flex:1;">
                        <option value="upstream" ${prTargetRepoDraft === 'upstream' ? 'selected' : ''}>Upstream</option>
                        <option value="origin" ${prTargetRepoDraft === 'origin' ? 'selected' : ''}>My Fork</option>
                      </select>`
                    : ''
                }
              </div>
              <button id="btn-create-pr" class="pg-btn primary" ${!g.ghAuthenticated || isRunning || prSubmitInFlight ? 'disabled' : ''} type="button">
                ${prSubmitInFlight ? 'Opening PR…' : prDraftMode ? 'Create Draft PR' : 'Create Pull Request'}
              </button>
            </div>`
              : ''
          }
        </div>

        <div class="pg-subcard">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;display:inline-flex;align-items:center;gap:6px;">${ICONS.branch}<span>Git Branch</span></strong>
            <div class="pg-actions-row">
              ${g.isFork ? '<span class="pg-badge">Fork</span>' : ''}
              <span class="pg-badge">${escapeHtml(g.branch)}</span>
            </div>
          </div>
          ${
            g.localBranches.length > 1
              ? `<select id="pop-branch-select" class="pg-input mono">
                  ${g.localBranches
                    .map(
                      (b) =>
                        `<option value="${escapeHtml(b)}" ${b === g.branch ? 'selected' : ''}>${escapeHtml(b)}</option>`,
                    )
                    .join('')}
                </select>`
              : ''
          }
          <div class="pg-actions-row">
            <input id="pop-new-branch" class="pg-input" style="flex:1;" type="text" placeholder="New branch (e.g. feat/navbar)" value="${escapeHtml(newBranchDraft)}" />
            <button id="pop-btn-create-branch" class="pg-btn" type="button">+ Create</button>
          </div>
        </div>

        <div class="pg-subcard">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">Save &amp; Sync</strong>
            <div class="pg-actions-row">
              <span class="pg-badge">${ICONS.shield} Secret-Safe</span>
              ${renderStepPill('Sync', snapshot.steps.git_sync)}
            </div>
          </div>
          <div class="pg-actions-row">
            <input id="commit-msg-input" class="pg-input" style="flex:1;" type="text" placeholder="What changed?" value="${escapeHtml(commitMessageDraft)}" />
            <button id="btn-git-sync" class="pg-btn primary" ${isRunning ? 'disabled' : ''} type="button">
              ${g.remoteUrl ? '⬆ Sync' : 'Commit'}
            </button>
          </div>
          ${showGitRun && run ? renderRunConsoleBlock(run) : ''}
        </div>
      `
          : ''
      }
    `;

    bindGitInitBlock('ghscope');
    if (showGitRun && run) bindRunConsoleListeners(body);

    const brSel = document.getElementById('pop-branch-select') as HTMLSelectElement | null;
    brSel?.addEventListener('change', async () => {
      const res = await callAppTool('app_manage_branch', { action: 'switch', branchName: brSel.value });
      if (res.structuredContent) applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      const br = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)?.branchResult;
      showToast(br?.ok ? br.message || 'Switched branch.' : br?.error || 'Could not switch branch.');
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
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
      const br = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)?.branchResult;
      showToast(br?.ok ? br.message || 'Created branch.' : br?.error || 'Failed to create branch.');
    });

    const commitInp = document.getElementById('commit-msg-input') as HTMLInputElement | null;
    commitInp?.addEventListener('input', () => {
      commitMessageDraft = commitInp.value;
    });
    document.getElementById('btn-git-sync')?.addEventListener('click', () => {
      void triggerStep('git_sync', false, commitMessageDraft);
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

    document.getElementById('btn-toggle-pr')?.addEventListener('click', () => {
      showPrForm = !showPrForm;
      renderSettingsDrawer();
    });
    const prTitleInp = document.getElementById('pr-title-input') as HTMLInputElement | null;
    prTitleInp?.addEventListener('input', () => {
      prTitleDraft = prTitleInp.value;
    });
    const prBranchInp = document.getElementById('pr-branch-input') as HTMLInputElement | null;
    prBranchInp?.addEventListener('input', () => {
      prBranchDraft = prBranchInp.value;
    });
    const prModeSel = document.getElementById('pr-mode-select') as HTMLSelectElement | null;
    prModeSel?.addEventListener('change', () => {
      prDraftMode = prModeSel.value !== 'ready';
      renderSettingsDrawer();
    });
    const prTargetSel = document.getElementById('pr-target-select') as HTMLSelectElement | null;
    prTargetSel?.addEventListener('change', () => {
      prTargetRepoDraft = prTargetSel.value === 'origin' ? 'origin' : 'upstream';
    });
    document.getElementById('btn-create-pr')?.addEventListener('click', async () => {
      if (prSubmitInFlight) return;
      prSubmitInFlight = true;
      renderSettingsDrawer();
      try {
        const res = await callAppTool('app_create_pr', {
          branchName: prBranchDraft,
          draft: prDraftMode,
          targetRepo: g.isFork ? prTargetRepoDraft : 'origin',
          commitMessage: commitMessageDraft || prTitleDraft,
          prTitle: prTitleDraft || commitMessageDraft,
        });
        const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
        const prRes = nextSnap?.draftPrResult;
        if (prRes?.ok && prRes.prUrl) {
          showPrForm = false;
          prTitleDraft = '';
          prBranchDraft = '';
          if (nextSnap) applySnapshot(nextSnap);
          showToast(prRes.existing ? `Updated existing PR: ${prRes.prUrl}` : `Opened PR: ${prRes.prUrl}`);
          void openUrlOrPane(prRes.prUrl);
        } else {
          if (nextSnap) applySnapshot(nextSnap);
          showToast(prRes?.error || 'Could not create Pull Request.');
        }
      } finally {
        prSubmitInFlight = false;
        if (activeDrawer === 'settings') renderSettingsDrawer();
      }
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
        'Please check if GitHub CLI (`gh`) is installed and walk me through signing into GitHub so I can sync repositories and open Pull Requests in PipeGravity.',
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

  /* ---------------- SCOPE 3: CHECKS (OpenSpec, Lint, Unit & Playwright Tests) ---------------- */
  if (settingsScope === 'checks') {
    const { gates, ecosystem } = s;
    const primaryVerifyStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
    const showSeparateLint = Boolean(gates.fastCheck && gates.fullVerify && gates.fastCheck !== gates.fullVerify);
    const showCheckRun =
      Boolean(run) &&
      (run?.step === 'fast_check' ||
        run?.step === 'full_verify' ||
        run?.step === 'e2e_test' ||
        run?.step === 'stage_e2e' ||
        run?.step === 'openspec_validate') &&
      (run.status === 'running' || run.status === 'failed' || forceExpandConsole);

    body.innerHTML = `
      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">OpenSpec Planning</strong>
          <span class="pg-badge ${ospec.initialized ? 'success' : ''}">
            ${
              ospec.initialized
                ? `${ospec.specsCount} spec${ospec.specsCount === 1 ? '' : 's'}${
                    ospec.activeChanges.length > 0
                      ? ` · ${ospec.activeChanges.length} change${ospec.activeChanges.length === 1 ? '' : 's'}`
                      : ''
                  }`
                : 'Optional'
            }
          </span>
        </div>
        ${
          ospec.initialized && ospec.activeChanges.length > 0
            ? ospec.activeChanges
                .map((ch) => {
                  const pct = ch.tasksTotal > 0 ? Math.round((ch.tasksDone / ch.tasksTotal) * 100) : 0;
                  return `
                  <div class="pg-subcard" style="background:var(--pg-bg-elevated);">
                    <div class="pg-card-head">
                      <strong style="font-size:12px;">${escapeHtml(ch.title)}</strong>
                      <span class="pg-badge">${ch.tasksDone}/${ch.tasksTotal}</span>
                    </div>
                    ${ch.tasksTotal > 0 ? `<div class="pg-progress-track"><div class="pg-progress-fill" style="width:${pct}%"></div></div>` : ''}
                    <div class="pg-actions-row">
                      ${ch.tasksUri ? `<button class="pg-file-chip" data-file-uri="${escapeHtml(ch.tasksUri)}" type="button">tasks.md</button>` : ''}
                      ${
                        allowMsg && ch.tasksDone < ch.tasksTotal
                          ? (() => {
                              const sentRecently = (buildSpecSentUntil[ch.id] || 0) > Date.now();
                              return `<button class="pg-pill-btn primary" data-build-spec="${escapeHtml(ch.id)}" ${sentRecently ? 'disabled' : ''} type="button">${
                                sentRecently ? 'Sent ✓' : `${ICONS.sparkles} Build Tasks`
                              }</button>`;
                            })()
                          : ''
                      }
                    </div>
                  </div>`;
                })
                .join('')
            : `<div class="pg-subtitle">Align on features before coding with lightweight <code>openspec/</code> specs.</div>`
        }
        <div class="pg-actions-row">
          ${allowMsg ? `<button id="btn-new-openspec" class="pg-btn" type="button">${ICONS.sparkles} ${ospec.initialized ? 'New Spec' : 'Set Up OpenSpec'}</button>` : ''}
          ${ospec.initialized && ospec.validateCommand ? `<button class="pg-btn" data-run-step="openspec_validate" ${isRunning ? 'disabled' : ''} type="button">Validate</button>` : ''}
        </div>
      </div>

      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Quality &amp; Playwright Tests</strong>
          <div class="pg-actions-row">
            ${ecosystem.linters.map((l) => `<span class="pg-badge">${escapeHtml(l)}</span>`).join('')}
            ${ecosystem.playwright.configured ? `<span class="pg-badge">Playwright</span>` : ''}
          </div>
        </div>
        <div class="pg-actions-row">
          ${primaryVerifyStep ? `<button class="pg-btn primary" data-run-step="${primaryVerifyStep}" ${isRunning ? 'disabled' : ''} type="button">${ICONS.check} Verify App</button>` : ''}
          ${showSeparateLint ? `<button class="pg-btn" data-run-step="fast_check" ${isRunning ? 'disabled' : ''} type="button">Quick Lint</button>` : ''}
          ${
            gates.e2eTest
              ? `<button class="pg-btn" data-run-step="e2e_test" ${isRunning ? 'disabled' : ''} type="button">${ICONS.play} Playwright</button>`
              : allowMsg
                ? `<button id="btn-add-playwright" class="pg-btn" type="button">${ICONS.sparkles} Add Playwright</button>`
                : ''
          }
          ${ecosystem.playwright.reportUri ? `<button class="pg-file-chip" data-file-uri="${escapeHtml(ecosystem.playwright.reportUri)}" type="button">Report</button>` : ''}
        </div>
        <div class="pg-actions-row">
          ${renderStepPill('Lint', snapshot.steps.fast_check)}
          ${renderStepPill('Verify', snapshot.steps.full_verify)}
          ${renderStepPill('E2E', snapshot.steps.e2e_test)}
        </div>
        ${showCheckRun && run ? renderRunConsoleBlock(run) : ''}
      </div>

      <details class="pg-details">
        <summary>Customize Check Commands</summary>
        <div class="pg-field-grid">
          <label class="pg-field-label">Quick Lint &amp; Typecheck
            <input id="set-g-fast" class="pg-input mono" type="text" placeholder="npm run lint" value="${escapeHtml(draft.fastCheck)}" />
          </label>
          <label class="pg-field-label">Full Verify &amp; Build
            <input id="set-g-verify" class="pg-input mono" type="text" placeholder="npm test && npm run build" value="${escapeHtml(draft.fullVerify)}" />
          </label>
          <label class="pg-field-label">Playwright E2E (Local)
            <input id="set-g-e2e-local" class="pg-input mono" type="text" placeholder="npx playwright test" value="${escapeHtml(draft.e2eTest)}" />
          </label>
          <label class="pg-field-label">Playwright E2E (Preview)
            <input id="set-g-e2e" class="pg-input mono" type="text" placeholder="npx playwright test" value="${escapeHtml(draft.stageE2e)}" />
          </label>
        </div>
        <div class="pg-actions-row" style="margin-top:8px;">
          <button id="btn-save-settings" class="pg-btn primary" type="button">Save Commands</button>
        </div>
      </details>
    `;

    if (showCheckRun && run) bindRunConsoleListeners(body);

    body.querySelectorAll('[data-file-uri]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const u = (btn as HTMLElement).dataset.fileUri || '';
        if (u) void openWorkspaceFile(u);
      });
    });
    body.querySelectorAll('[data-run-step]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const st = (btn as HTMLElement).dataset.runStep || '';
        if (st) void triggerStep(st, false);
      });
    });
    body.querySelectorAll('[data-build-spec]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = (btn as HTMLElement).dataset.buildSpec || '';
        if (!id || (buildSpecSentUntil[id] || 0) > Date.now()) return;
        buildSpecSentUntil[id] = Date.now() + 4500;
        renderSettingsDrawer();
        window.setTimeout(() => {
          if (activeDrawer === 'settings' && settingsScope === 'checks') {
            renderSettingsDrawer();
          }
        }, 4600);
        void sendPromptToAgent(
          `Please implement the remaining tasks in \`${ospec.dirName || 'openspec'}/changes/${id}/\` inside \`${snapshot?.workspace || ''}\`.`,
          `Asked agent to build "${id}".`,
        );
      });
    });
    document.getElementById('btn-new-openspec')?.addEventListener('click', () => {
      void sendPromptToAgent(
        `Please help me plan a new feature using OpenSpec (\`openspec/\`) in \`${snapshot?.workspace || ''}\`.`,
        'Started OpenSpec planning in chat.',
      );
    });
    document.getElementById('btn-add-playwright')?.addEventListener('click', () => {
      void sendPromptToAgent(
        `Please set up Playwright (\`@playwright/test\`) in \`${snapshot?.workspace || ''}\` with a fast smoke test.`,
        'Asked agent to add Playwright E2E test.',
      );
    });
    document.getElementById('btn-save-settings')?.addEventListener('click', () => void saveSettings(false));
    return;
  }

  /* ---------------- SCOPE 4: CLOUD (Account & Project Picker, Website URLs, Hosting & Deploy Commands) ---------------- */
  if (settingsScope === 'cloud') {
    if (!cloudAccountsLoaded && !cloudAccountsLoading) {
      void loadCloudAccounts(false);
    } else if (draft.gcpAccount && !cloudProjectsByAccount[draft.gcpAccount] && !cloudProjectsLoading && !cloudReauthRequired) {
      void loadCloudProjects(draft.gcpAccount, false);
    }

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

    body.innerHTML = `
      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Google Cloud Account &amp; Project</strong>
          ${
            cloudReauthRequired
              ? `<span class="pg-badge warn">Re-auth needed</span>`
              : draft.gcpAccount && draft.gcpProjectId
                ? `<span class="pg-badge success">Workspace-Isolated</span>`
                : draft.gcpAccount
                  ? `<span class="pg-badge success">Account Connected</span>`
                  : `<span class="pg-badge">Per-Workspace</span>`
          }
        </div>
        <div class="pg-subtitle" style="margin-bottom:8px;">
          Auto-saves for <strong>${escapeHtml(formatDisplayProjectName(s.projectName))}</strong> only — never mutates global <code>gcloud config</code>.
        </div>
        ${
          !cloudGcloudInstalled
            ? `<div class="pg-subtitle" style="color:var(--pg-warn);margin-bottom:8px;">Google Cloud CLI (<code>gcloud</code>) was not detected on PATH. You can enter a Project ID &amp; Region manually below.</div>`
            : ''
        }
        <div class="pg-field-grid">
          <label class="pg-field-label">Google Account
            <div style="display:flex;gap:6px;align-items:center;">
              <select id="set-gcp-account" class="pg-input mono" style="flex:1;min-width:0;">
                <option value="">${cloudAccountsLoading ? 'Loading signed-in accounts…' : 'Select Google account…'}</option>
                ${accountOptions
                  .map(
                    (email) =>
                      `<option value="${escapeHtml(email)}" ${email === draft.gcpAccount ? 'selected' : ''}>${escapeHtml(email)}</option>`,
                  )
                  .join('')}
              </select>
              <button id="btn-cloud-login" class="pg-btn" ${cloudLoginInFlight ? 'disabled' : ''} type="button" title="Add or re-authenticate a Google account">
                ${cloudLoginInFlight ? 'Signing in…' : cloudReauthRequired ? 'Re-auth' : '+ Add'}
              </button>
              ${
                cloudLoginInFlight
                  ? `<button id="btn-cloud-cancel-login" class="pg-btn" type="button" title="Cancel pending browser sign-in">Cancel</button>`
                  : ''
              }
              <button id="btn-cloud-refresh-accounts" class="pg-btn" ${cloudAccountsLoading ? 'disabled' : ''} type="button" title="Refresh signed-in accounts">↻</button>
            </div>
          </label>

          <label class="pg-field-label">GCP / Firebase Project
            <div style="display:flex;gap:6px;align-items:center;">
              <select id="set-gcp-project-select" class="pg-input mono" style="flex:1;min-width:0;">
                <option value="">${
                  cloudProjectsLoading
                    ? 'Loading projects…'
                    : draft.gcpAccount
                      ? projectsForAccount.length
                        ? 'Select GCP project…'
                        : 'No projects yet — click + New'
                      : 'Select a Google account first…'
                }</option>
                ${projectsForAccount
                  .map(
                    (p) =>
                      `<option value="${escapeHtml(p.projectId)}" ${p.projectId === draft.gcpProjectId ? 'selected' : ''}>${escapeHtml(p.projectId)}${p.name && p.name !== p.projectId ? ` — ${escapeHtml(p.name)}` : ''}</option>`,
                  )
                  .join('')}
                <option value="__manual__" ${showManualProjectInput ? 'selected' : ''}>Enter Project ID manually…</option>
              </select>
              <button id="btn-toggle-create-gcp-project" class="pg-btn" ${!draft.gcpAccount ? 'disabled' : ''} type="button" title="Create a new GCP project under this account">+ New</button>
              <button id="btn-cloud-refresh-projects" class="pg-btn" ${!draft.gcpAccount || cloudProjectsLoading ? 'disabled' : ''} type="button" title="Refresh GCP projects">↻</button>
            </div>
          </label>
          ${
            showManualProjectInput
              ? `<div class="pg-actions-row" style="gap:6px;">
                  <input id="set-gcp-project" class="pg-input mono" style="flex:1;" type="text" placeholder="my-gcp-project-id" value="${escapeHtml(draft.gcpProjectId)}" />
                  <button id="btn-save-cloud-identity" class="pg-btn primary" type="button">Save ID</button>
                </div>`
              : ''
          }
          ${
            draft.gcpAccount && (hasZeroProjects || showCreateGcpProject)
              ? `<div class="pg-subcard" style="background:var(--pg-bg-elevated);padding:8px 10px;margin:2px 0;">
                  <div class="pg-subtitle" style="margin-bottom:6px;">
                    ${
                      hasZeroProjects
                        ? `No GCP projects exist yet for <strong>${escapeHtml(draft.gcpAccount)}</strong>. Create one here:`
                        : `Create a new GCP project under <strong>${escapeHtml(draft.gcpAccount)}</strong>:`
                    }
                  </div>
                  <div class="pg-actions-row" style="gap:6px;">
                    <input id="set-new-gcp-project-id" class="pg-input mono" style="flex:1;" type="text" placeholder="my-app-1234" value="${escapeHtml(newGcpProjectIdDraft)}" />
                    <button id="btn-create-gcp-project" class="pg-btn primary" ${cloudCreateProjectInFlight ? 'disabled' : ''} type="button">
                      ${cloudCreateProjectInFlight ? 'Creating…' : 'Create'}
                    </button>
                  </div>
                  <div class="pg-actions-row" style="margin-top:6px;gap:6px;">
                    ${
                      allowMsg
                        ? `<button id="btn-ask-create-gcp-project" class="pg-btn" type="button">${ICONS.sparkles} Ask Agent</button>`
                        : ''
                    }
                    <button id="btn-open-gcp-console" class="pg-btn" type="button">Cloud Console ↗</button>
                  </div>
                </div>`
              : ''
          }

          <label class="pg-field-label">Cloud Region
            <select id="set-gcp-region-select" class="pg-input mono">
              <option value="">Select region…</option>
              ${COMMON_GCP_REGIONS.map(
                (r) => `<option value="${r}" ${r === draft.gcpRegion ? 'selected' : ''}>${r}</option>`,
              ).join('')}
              <option value="__custom__" ${showCustomRegionInput ? 'selected' : ''}>Custom region…</option>
            </select>
          </label>
          ${
            showCustomRegionInput
              ? `<div class="pg-actions-row" style="gap:6px;">
                  <input id="set-gcp-region" class="pg-input mono" style="flex:1;" type="text" placeholder="us-west1" value="${escapeHtml(draft.gcpRegion)}" />
                  <button id="btn-save-cloud-region" class="pg-btn primary" type="button">Save Region</button>
                </div>`
              : ''
          }
        </div>
        ${
          cloudAuthError
            ? `<div class="pg-subtitle" style="color:var(--pg-danger);margin-top:6px;">${escapeHtml(cloudAuthError)}</div>`
            : ''
        }
      </div>

      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Hosting Provider</strong>
          ${
            s.ecosystem.cloud.providerLabel
              ? `<span class="pg-badge success">${escapeHtml(s.ecosystem.cloud.providerLabel)}</span>`
              : `<span class="pg-badge">Not connected</span>`
          }
        </div>
        ${
          draft.prodUrl || draft.stageUrl
            ? `<div class="pg-actions-row" style="margin-bottom:6px;">
                ${draft.prodUrl ? `<button class="pg-file-chip" data-ext-url="${escapeHtml(draft.prodUrl)}" type="button">Live: ${escapeHtml(formatDisplayHost(draft.prodUrl))} ↗</button>` : ''}
                ${draft.stageUrl ? `<button class="pg-file-chip" data-ext-url="${escapeHtml(draft.stageUrl)}" type="button">Preview: ${escapeHtml(formatDisplayHost(draft.stageUrl))} ↗</button>` : ''}
              </div>`
            : ''
        }
        <div class="pg-actions-row">
          <button id="btn-setup-firebase" class="pg-btn primary" type="button">${ICONS.sparkles} Firebase Hosting</button>
          <button id="btn-setup-cloudrun" class="pg-btn primary" type="button">${ICONS.sparkles} Google Cloud Run</button>
        </div>
      </div>

      <details class="pg-details">
        <summary>URLs &amp; Deploy Commands (Advanced)</summary>
        <div class="pg-field-grid" style="margin-top:6px;">
          <label class="pg-field-label">Live Website URL (Production)
            <input id="set-prod-url" class="pg-input mono" type="text" placeholder="https://example.com" value="${escapeHtml(draft.prodUrl)}" />
          </label>
          <label class="pg-field-label">Preview / Staging URL
            <input id="set-stage-url" class="pg-input mono" type="text" placeholder="https://preview.example.com" value="${escapeHtml(draft.stageUrl)}" />
          </label>
          <label class="pg-field-label">Publish Production Command
            <input id="set-g-prod" class="pg-input mono" type="text" value="${escapeHtml(draft.deployProd)}" />
          </label>
          <label class="pg-field-label">Deploy Preview Command
            <input id="set-g-stage" class="pg-input mono" type="text" value="${escapeHtml(draft.deployStage)}" />
          </label>
          <label class="pg-field-label">Rollback Command (Optional)
            <input id="set-g-rollback" class="pg-input mono" type="text" value="${escapeHtml(draft.rollbackProd)}" />
          </label>
        </div>
        <div class="pg-actions-row" style="margin-top:8px;">
          <button id="btn-save-settings" class="pg-btn primary" type="button">Save Cloud Settings</button>
          <button id="btn-export-config" class="pg-btn" type="button">Export JSON</button>
        </div>
      </details>
    `;

    body.querySelectorAll('[data-ext-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const u = (btn as HTMLElement).dataset.extUrl || '';
        if (u) void openUrlOrPane(u);
      });
    });

    const acctSel = document.getElementById('set-gcp-account') as HTMLSelectElement | null;
    acctSel?.addEventListener('change', () => {
      draft.gcpAccount = acctSel.value.trim();
      cloudReauthRequired = false;
      cloudAuthError = '';
      void saveCloudIdentityOnly(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion);
      if (draft.gcpAccount) {
        void loadCloudProjects(draft.gcpAccount, false);
      }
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
      void saveCloudIdentityOnly(draft.gcpAccount, draft.gcpProjectId, draft.gcpRegion);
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
    document.getElementById('btn-cloud-cancel-login')?.addEventListener('click', () => {
      void cancelCloudLogin();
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
      const targetReg = (regInp?.value || draft.gcpRegion || 'us-west1').trim();
      void sendPromptToAgent(
        `Please create a new Google Cloud project for \`${snapshot?.workspace || ''}\` under \`--account=${targetAcct}\` (region \`${targetReg}\`) without mutating global \`gcloud config\`, and save \`cloud: { gcpAccount, gcpProjectId, gcpRegion }\` into PipeGravity via \`configure_pipegravity\`.`,
        'Asked agent to create a new GCP project.',
      );
    });
    document.getElementById('btn-open-gcp-console')?.addEventListener('click', () => {
      void openUrlOrPane('https://console.cloud.google.com/projectcreate');
    });
    document.getElementById('btn-save-cloud-identity')?.addEventListener('click', () => {
      const projVal = (projInp?.value ?? draft.gcpProjectId ?? '').trim();
      draft.gcpProjectId = projVal;
      void saveCloudIdentityOnly(draft.gcpAccount, projVal, draft.gcpRegion);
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
    document.getElementById('btn-save-settings')?.addEventListener('click', () => void saveSettings(false));
    document.getElementById('btn-export-config')?.addEventListener('click', () => void saveSettings(true));
    return;
  }

  /* ---------------- SCOPE 5: ABOUT (Merged About + Updates + GitHub Support / Feedback / PRs) ---------------- */
  const diagCount = snapshot.diagnostics?.totalCount || 0;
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
        if (activeDrawer === 'settings' && settingsScope === 'about') {
          renderSettingsDrawer();
        }
      });
  }
  const hasUpdate = Boolean(upd?.updateAvailable);
  body.innerHTML = `
    <div class="pg-subcard">
      <div class="pg-card-head">
        <div style="display:flex;align-items:center;gap:7px;">
          <span class="pg-logo-dot" style="width:13px;height:13px;"></span>
          <strong style="font-size:13.5px;">PipeGravity</strong>
          <span class="pg-badge">v0.3.12</span>
        </div>
        <span class="pg-badge success">AGPL-3.0-only</span>
      </div>
      <div class="pg-kv-list">
        <div class="pg-kv-row">
          <span class="pg-subtitle">Runtime</span>
          <strong>0 Deps · 127.0.0.1 Local-Only</strong>
        </div>
        <div class="pg-kv-row">
          <span class="pg-subtitle">Privacy</span>
          <strong>Zero Secret Reads · AGPLv3</strong>
        </div>
      </div>
      <div class="pg-actions-row">
        <button class="pg-file-chip" data-ext-url="${escapeHtml(repoUrl)}" type="button">${ICONS.github}<span>GitHub ↗</span></button>
        <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/releases`)}" type="button"><span>Releases ↗</span></button>
        <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/blob/main/LICENSE`)}" type="button"><span>LICENSE ↗</span></button>
        <button class="pg-file-chip" data-ext-url="https://github.com/rbaccaro" type="button"><span>@rbaccaro ↗</span></button>
      </div>
    </div>

    <div class="pg-subcard">
      <div class="pg-card-head">
        <strong style="font-size:12.5px;">Update Plugin</strong>
        <span class="pg-badge ${hasUpdate ? 'warning' : upd?.checked && upd.ok ? 'success' : ''}">
          ${
            updateCheckInFlight
              ? 'Checking…'
              : hasUpdate
                ? `v${escapeHtml(upd?.latestVersion || '')} available`
                : upd?.checked && upd.ok
                  ? 'Up to date'
                  : 'Check GitHub'
          }
        </span>
      </div>
      <div class="pg-subtitle">
        ${
          hasUpdate
            ? `New SHA-256-verified release <strong>v${escapeHtml(upd?.latestVersion || '')}</strong> is ready. Project settings stay untouched.`
            : upd?.error
              ? escapeHtml(upd.error)
              : 'Checks GitHub Releases (zero telemetry) and verifies SHA-256 before installing.'
        }
      </div>
      <div class="pg-actions-row">
        <button id="btn-update-plugin" class="pg-btn ${hasUpdate ? 'primary' : ''}" ${!hasUpdate || pluginUpdateInFlight ? 'disabled' : ''} type="button">
          ${pluginUpdateInFlight ? 'Updating…' : hasUpdate ? `Update to v${escapeHtml(upd?.latestVersion || '')}` : 'Update Plugin'}
        </button>
        <button id="btn-check-update" class="pg-btn" ${updateCheckInFlight || pluginUpdateInFlight ? 'disabled' : ''} type="button">
          ${ICONS.reload} ${updateCheckInFlight ? 'Checking…' : 'Check'}
        </button>
        ${
          hasUpdate && upd?.releaseUrl
            ? `<button class="pg-file-chip" data-ext-url="${escapeHtml(upd.releaseUrl)}" type="button"><span>Notes ↗</span></button>`
            : ''
        }
      </div>
    </div>

    <div class="pg-subcard">
      <div class="pg-card-head">
        <strong style="font-size:12.5px;">Feedback &amp; Pull Requests</strong>
        ${
          g.ghAuthenticated
            ? `<span class="pg-badge success">@${escapeHtml(s.githubAccount || g.ghLogin || 'GitHub')}</span>`
            : `<span class="pg-badge">GitHub Guest</span>`
        }
      </div>

      ${
        (snapshot.diagnostics?.entries || []).filter(
          (e) => e.category === 'ui_error' || e.source === 'ui' || e.source === 'server' || e.source === 'proxy',
        ).length > 0
          ? `
        <div class="pg-pub-blocker" style="gap:6px;padding:8px 10px;">
          <div class="pg-pub-stage-head">
            <span class="pg-pub-stage-title" style="color:var(--pg-danger);font-size:11.5px;">${ICONS.alert}<span>Captured Plugin Error(s)</span></span>
          </div>
          ${(snapshot.diagnostics?.entries || [])
            .filter(
              (e) =>
                e.category === 'ui_error' ||
                e.category === 'server_error' ||
                e.category === 'proxy_error',
            )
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

      <div class="pg-choice-pills" role="group" aria-label="Feedback type">
        <button class="pg-choice-pill ${feedbackKindDraft === 'feature' ? 'active' : ''}" data-fb-kind="feature" type="button">${ICONS.sparkles}<span>Idea</span></button>
        <button class="pg-choice-pill ${feedbackKindDraft === 'bug' ? 'active' : ''}" data-fb-kind="bug" type="button">${ICONS.alert}<span>Bug</span></button>
        <button class="pg-choice-pill ${feedbackKindDraft === 'pr' ? 'active' : ''}" data-fb-kind="pr" type="button">${ICONS.branch}<span>Fix PR</span></button>
        <button class="pg-choice-pill ${feedbackKindDraft === 'discussion' ? 'active' : ''}" data-fb-kind="discussion" type="button">${ICONS.message}<span>Ask</span></button>
      </div>

      <textarea id="evolve-prompt-input" class="pg-textarea" placeholder="${
        feedbackKindDraft === 'discussion'
          ? 'Ask a question on GitHub Discussions...'
          : feedbackKindDraft === 'bug'
            ? 'Describe the bug — click Fix & Open PR to dispatch a ready-to-go PR automatically...'
            : feedbackKindDraft === 'pr'
              ? 'Describe an agnostic, reusable improvement to build & submit as a Draft PR...'
              : 'What feature or integration would help you build faster?'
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
        <div class="pg-details" style="display:flex;flex-direction:column;gap:8px;">
          <div style="font-weight:600;font-size:12px;">Sanitized Issue Preview (Zero Secrets):</div>
          <pre class="pg-error-stack" style="max-height:130px;">${escapeHtml(`# ${proposalPreviewCache.title}\n\n${proposalPreviewCache.body}`)}</pre>
          <div class="pg-actions-row">
            <button id="btn-confirm-upstream-issue" class="pg-btn primary" type="button">${ICONS.github} Submit Issue ↗</button>
            <button id="btn-close-proposal" class="pg-btn" type="button">Cancel</button>
          </div>
        </div>`
          : ''
      }
    </div>

    <div class="pg-subcard">
      <div class="pg-switch-row">
        <div>
          <strong style="font-size:12.5px;">Auto-Report Plugin Crashes</strong>
          <div class="pg-subtitle">
            ${
              g.ghAuthenticated
                ? 'Opt-in (OFF by default): auto-files fingerprint-deduplicated crash issues to GitHub.'
                : 'Opt-in (OFF by default): sign in to GitHub CLI (gh) to enable.'
            }
          </div>
        </div>
        <input id="toggle-auto-report-crashes" class="pg-toggle-input" type="checkbox" ${snapshot.autoReportCrashes ? 'checked' : ''} ${!g.ghAuthenticated ? 'disabled' : ''} aria-label="Auto-Report Plugin Crashes to GitHub" />
      </div>
    </div>

    <div class="pg-actions-row" style="justify-content:space-between;align-items:center;">
      <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/security/advisories/new`)}" type="button">${ICONS.shield}<span>Security Report ↗</span></button>
      ${
        diagCount > 0
          ? `<button id="btn-clear-diagnostics" class="pg-file-chip" type="button"><span>Clear Diagnostics (${diagCount})</span></button>`
          : `<span class="pg-subtitle" style="font-size:11px;">0 local errors</span>`
      }
    </div>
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
      if (activeDrawer === 'settings' && settingsScope === 'about') renderSettingsDrawer();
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
      if (activeDrawer === 'settings' && settingsScope === 'about') renderSettingsDrawer();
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

  const pluginDiagEntries = (snapshot.diagnostics?.entries || []).filter(
    (e) =>
      e.category === 'ui_error' ||
      e.category === 'server_error' ||
      e.category === 'proxy_error',
  );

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
  pinnedWorkspace = nextWs;
  loadedBridgeOrigin = '';
  loadedWorkspace = '';
  capturedErrors = [];
  selectedElement = null;
  currentRoute = '/';
  const routeInp = document.getElementById('route-input') as HTMLInputElement | null;
  if (routeInp) routeInp.value = '/';
  $('selection-bar').classList.remove('visible');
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
    next.autoHeal &&
    canSendMessage() &&
    next.currentRun.runId &&
    !autoHealedSignatures.has(next.currentRun.runId)
  ) {
    autoHealedSignatures.add(next.currentRun.runId);
    const r = next.currentRun;
    const prompt = [
      `[PipeGravity Auto-Heal] Step **${r.label}** (\`${r.command}\`) failed in \`${next.workspace}\`. Please inspect the output below and apply a minimal, clean fix:`,
      '',
      '```text',
      r.logTail.slice(-5000),
      '```',
    ].join('\n');
    void sendPromptToAgent(prompt, `Auto-healing "${r.label}" quietly in background…`, {
      background: true,
    });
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
  if (activeDrawer === 'history') {
    const histEl = document.getElementById('drawer-history');
    if (!(opts.fromPoll && hasFocusedFormControl(histEl))) {
      const openHistDetails = captureOpenDetailsSummaries(histEl);
      renderHistoryDrawer();
      restoreOpenDetailsSummaries(histEl, openHistDetails);
    }
  }
  if (activeDrawer === 'settings') {
    const setEl = document.getElementById('drawer-settings');
    if (!(opts.fromPoll && hasFocusedFormControl(setEl))) {
      captureCurrentSettingsInputs();
      const openSetDetails = captureOpenDetailsSummaries(setEl);
      renderSettingsDrawer();
      restoreOpenDetailsSummaries(setEl, openSetDetails);
    }
  }

  if (
    (!wasRunning && next.preview.running) ||
    (next.preview.running && prevDevPort !== next.preview.devPort)
  ) {
    const iframe = $('preview-iframe') as HTMLIFrameElement;
    iframe.src = `${next.preview.bridgeUrl}${currentRoute}`;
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
  $('btn-open-history').innerHTML = ICONS.history;
  $('settings-icon-slot').innerHTML = ICONS.settings;
  $('btn-nav-reload').innerHTML = ICONS.reload;
  $('btn-device-cycle').innerHTML = ICONS.desktop;
  $('btn-rotate').innerHTML = ICONS.rotate;
  $('btn-inspect').innerHTML = ICONS.select;
  $('btn-popout').innerHTML = ICONS.external;
  $('btn-close-history').innerHTML = ICONS.close;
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
  $('btn-open-history').addEventListener('click', () =>
    openDrawer(activeDrawer === 'history' ? null : 'history'),
  );
  $('btn-open-settings').addEventListener('click', () =>
    openDrawer(activeDrawer === 'settings' ? null : 'settings'),
  );
  $('btn-close-history').addEventListener('click', () => openDrawer(null));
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

  document.getElementById('btn-dismiss-width-tip')?.addEventListener('click', () => {
    widthTipDismissed = true;
    updateWidthTipBanner();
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
      if (snapshot?.autoHeal && canSendMessage() && !autoHealedSignatures.has(sig)) {
        autoHealedSignatures.add(sig);
        const prompt = [
          `[PipeGravity Auto-Heal] Please diagnose and fix this runtime error captured in Live Preview:`,
          `- **Workspace**: \`${snapshot.workspace}\``,
          `- **Route**: \`${err.route}\``,
          `- **Type**: \`${err.kind}\``,
          `- **Message**: ${err.message}`,
          err.stack ? `\n\`\`\`text\n${err.stack}\n\`\`\`` : '',
        ]
          .filter(Boolean)
          .join('\n');
        void sendPromptToAgent(prompt, 'Auto-healing runtime issue quietly in background…', {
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
    try {
      const res = await callAppTool('app_get_status');
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
    } catch {
      // ignore
    }
  }
  void selectedElement;
}

void boot();
