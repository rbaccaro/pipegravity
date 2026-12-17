// SPDX-License-Identifier: AGPL-3.0-only
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { ICONS } from './icons';
import type {
  BrowseFoldersResult,
  CapturedRuntimeError,
  CheckpointCommit,
  PipeGravitySnapshot,
  SelectedElementPayload,
  StepRecord,
} from './types';

const app = new App({ name: 'PipeGravity', version: '0.2.4' }, {});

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

let snapshot: PipeGravitySnapshot | null = null;
let pinnedWorkspace = '';
let loadedWorkspace = '';
let lastSeenWorkspaceEpoch = 0;
let epochSwitchInFlight = false;
let newProjectNameDraft = '';
let newProjectParentDraft = '';
let existingFolderDraft = '';
let manualFolderOverlayMode: 'choose' | 'create' | null = null;
let awaitingChatWorkspaceBind = false;
let folderBrowserTarget: 'open_existing' | 'new_parent' | null = null;
let folderBrowserData: BrowseFoldersResult | null = null;
let folderBrowserLoading = false;
let checkpoints: CheckpointCommit[] = [];
let activeMode: 'preview' | 'publish' = 'preview';
let activeDrawer: 'history' | 'settings' | null = null;
let projectPopoverOpen = false;
let forceExpandConsole = false;

// Preview state (persisted across mode switches)
let loadedBridgeOrigin = '';
let currentRoute = '/';
let deviceMode: 'desktop' | 'tablet' | 'mobile' = 'desktop';
let landscape = false;
let inspectMode = false;
let previewDarkTheme = true;
let selectedElement: SelectedElementPayload | null = null;
let capturedErrors: CapturedRuntimeError[] = [];
let errorDrawerOpen = false;

// Ship, GitHub & confirmation state
let pendingProdAction: 'deploy_prod' | 'rollback_prod' | null = null;
let pendingRestore: { hash: string; mode: 'restore' | 'revert' } | null = null;
let commitMessageDraft = '';
let newBranchDraft = '';
let showPublishForm = false;
let publishRepoNameDraft = '';
let publishVisibilityDraft: 'private' | 'public' = 'private';
let showPrForm = false;
let prBranchDraft = '';
let prTitleDraft = '';
let prDraftMode = true;
let prTargetRepoDraft: 'upstream' | 'origin' = 'upstream';
let gitNameDraft = '';
let gitEmailDraft = '';
let mergeConflictHint = false;
let settingsTab: 'config' | 'support' | 'about' = 'config';
let configSubtab: 'general' | 'checks' | 'cloud' | 'env' = 'general';
let supportSubtab: 'report' | 'pr' = 'report';
let reportKindDraft: 'feature' | 'bug' | 'discussion' = 'feature';
let evolvePromptDraft = '';
let proposalPreviewCache: { title: string; body: string } | null = null;
let widthTipDismissed = false;

interface SettingsFormDraft {
  workspace: string;
  projectName: string;
  devCommand: string;
  devPort: number;
  baseBranch: string;
  stageUrl: string;
  prodUrl: string;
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

function showToast(msg: string) {
  const toast = $('pg-toast');
  toast.textContent = msg;
  toast.classList.add('visible');
  window.setTimeout(() => {
    toast.classList.remove('visible');
  }, 3600);
}

function canSendMessage(): boolean {
  return Boolean(app.getHostCapabilities()?.message);
}

function canUpdateContext(): boolean {
  return Boolean(app.getHostCapabilities()?.updateModelContext);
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

  if (opts.background) {
    try {
      const sendRawRequest = app.request.bind(app) as unknown as (
        request: { method: string; params: Record<string, unknown> },
        resultSchema: typeof BgMessageResponseSchema,
      ) => Promise<z.infer<typeof BgMessageResponseSchema>>;

      const res = await sendRawRequest(
        {
          method: 'ui/message',
          params: {
            role: 'user',
            content: [{ type: 'text', text: prompt }],
            _meta: {
              'com.google.antigravity/message': {
                target: 'new',
              },
            },
          },
        },
        BgMessageResponseSchema,
      );
      if (!res?.isError) {
        showToast(toastText);
        return;
      }
    } catch {
      // Fall back cleanly to foreground message if host doesn't support background threads
    }
  }

  await app.sendMessage({
    role: 'user',
    content: [{ type: 'text', text: prompt }],
  });
  showToast(toastText);
}

function callAppTool(name: string, args: Record<string, unknown> = {}) {
  const ws = pinnedWorkspace || snapshot?.workspace || '';
  const mergedArgs = ws && args.workspacePath === undefined ? { workspacePath: ws, ...args } : args;
  return app.callServerTool({
    name,
    arguments: mergedArgs,
  });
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
  ) => Promise<z.infer<typeof AuxPaneResponseSchema>>;

  return sendExtensionRequest(
    {
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType, uri },
    },
    AuxPaneResponseSchema,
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
  const isPreviewActive = activeMode === 'preview' && activeDrawer === null;
  const isPublishActive = activeMode === 'publish' && activeDrawer === null;

  const previewBtn = $('tab-btn-preview');
  previewBtn.classList.toggle('active', isPreviewActive);
  previewBtn.setAttribute('aria-pressed', String(activeMode === 'preview'));

  const publishBtn = $('btn-publish-cta');
  publishBtn.classList.toggle('active', isPublishActive);
  publishBtn.setAttribute('aria-pressed', String(activeMode === 'publish'));

  $('btn-open-history').classList.toggle('active', activeDrawer === 'history');
  $('btn-open-settings').classList.toggle('active', activeDrawer === 'settings');
}

function setMode(mode: 'preview' | 'publish') {
  activeMode = mode;
  $('panel-preview').classList.toggle('active', mode === 'preview');
  $('panel-publish').classList.toggle('active', mode === 'publish');
  syncNavHighlights();
  if (mode === 'preview') {
    window.requestAnimationFrame(updateViewportLayout);
  }
}

function openDrawer(drawer: 'history' | 'settings' | null) {
  activeDrawer = drawer;
  projectPopoverOpen = false;
  $('project-popover').classList.remove('open');
  $('btn-project-menu').classList.remove('open');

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

function setSettingsTab(tab: 'config' | 'support' | 'about') {
  if (settingsTab === 'config') {
    captureCurrentConfigSubtabInputs();
  }
  settingsTab = tab;
  (['config', 'support', 'about'] as const).forEach((t) => {
    const btn = document.getElementById(`set-tab-${t}`);
    if (btn) {
      const isAct = t === tab;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    }
  });
  const subEl = document.getElementById('drawer-settings-subtitle');
  if (subEl) {
    subEl.textContent =
      tab === 'config'
        ? 'Auto-detected or chat-configured — 100% manually editable'
        : tab === 'support'
          ? 'Questions, feature ideas, bug reports & PRs on GitHub'
          : 'Open-source architecture, privacy guarantees & AGPLv3 license';
  }
  if (activeDrawer === 'settings') {
    renderSettingsDrawer();
  }
}

function applyInitialTabParam(rawTab?: string) {
  if (!rawTab) return;
  if (rawTab === 'preview') {
    openDrawer(null);
    setMode('preview');
  } else if (rawTab === 'publish' || rawTab === 'ship' || rawTab === 'pipeline') {
    openDrawer(null);
    setMode('publish');
  } else if (rawTab === 'history') {
    openDrawer('history');
  } else if (rawTab === 'support') {
    setSettingsTab('support');
    openDrawer('settings');
  } else if (rawTab === 'about') {
    setSettingsTab('about');
    openDrawer('settings');
  } else if (rawTab === 'settings' || rawTab === 'tools') {
    setSettingsTab('config');
    openDrawer('settings');
  }
}

function updateWidthTipBanner() {
  const tip = document.getElementById('width-tip-bar');
  if (!tip) return;
  const shouldShow =
    !widthTipDismissed && activeMode === 'preview' && window.innerWidth > 0 && window.innerWidth < 520;
  tip.classList.toggle('visible', shouldShow);
}

function updateViewportLayout() {
  updateWidthTipBanner();
  const stage = $('preview-stage');
  const frame = $('iframe-frame');
  const dimsBadge = $('viewport-dims');
  const rotateBtn = $('btn-rotate');

  document.querySelectorAll('[data-device]').forEach((btn) => {
    const mode = (btn as HTMLElement).dataset.device;
    btn.classList.toggle('active', mode === deviceMode);
  });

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
  if (!ms || ms < 0) return '';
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
  const srvBtn = $('btn-toggle-server');
  const restartBtn = $('btn-restart-server') as HTMLButtonElement;
  if (action === 'restart') {
    restartBtn.disabled = true;
    srvBtn.textContent = 'Restarting…';
  } else {
    srvBtn.textContent = action === 'start' ? 'Starting…' : 'Stopping…';
  }
  try {
    const res = await callAppTool('app_toggle_preview', { action });
    if (res.structuredContent) {
      const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot;
      if (action === 'restart') {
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
  } finally {
    restartBtn.disabled = false;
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
    ].join('\n');
    void sendPromptToAgent(prompt, 'Asked agent to set up & start preview.');
  });

  document.getElementById('btn-open-preview-settings')?.addEventListener('click', () => {
    openDrawer('settings');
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
    const res = await app.callServerTool({
      name: 'app_browse_folders',
      arguments: dirPath ? { dirPath } : {},
    });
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
  const subbar = document.querySelector('#panel-preview .pg-subbar') as HTMLElement | null;
  const isUnbound = snapshot?.workspaceState === 'needs_project_folder';
  const showOverlay = Boolean(isUnbound || manualFolderOverlayMode !== null);

  overlay.classList.toggle('visible', showOverlay);
  if (subbar) {
    subbar.style.display = showOverlay ? 'none' : 'flex';
  }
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
  const createFirst = manualFolderOverlayMode === 'create' || (isUnbound && openIdeProjects.length === 0 && manualFolderOverlayMode !== 'choose');

  const openExistingCard = `
    <div class="pg-card">
      <div class="pg-card-head">
        <strong style="font-size:13.5px;">Open an Existing Project Folder</strong>
        <button id="btn-browse-existing" class="pg-btn ${folderBrowserTarget === 'open_existing' ? '' : 'primary'}" type="button">
          ${ICONS.folder} ${folderBrowserTarget === 'open_existing' ? 'Hide Folders' : 'Browse Folders…'}
        </button>
      </div>
      <div class="pg-subtitle">Pick your project folder visually below, or paste its folder path:</div>
      ${renderFolderBrowserWidget('open_existing')}
      <div class="pg-actions-row">
        <input id="unbound-existing-dir" class="pg-input mono" style="flex:1;" type="text" placeholder="e.g. ~/Documents/Apps/my-existing-app" value="${escapeHtml(existingFolderDraft)}" />
        <button id="btn-open-existing-dir" class="pg-btn" type="button">Open Path</button>
      </div>
    </div>
  `;

  const createNewCard = `
    <div class="pg-card">
      <div class="pg-card-head">
        <strong style="font-size:13.5px;">Start a Brand-New Project</strong>
        <span class="pg-badge">${isUnbound ? 'No Folder Open Yet' : 'New Folder'}</span>
      </div>
      <div class="pg-subtitle">
        Create a clean folder with live preview &amp; version history ready${
          suggestedParent
            ? ''
            : ' — pick or enter where you want your new project saved'
        }.
      </div>
      <div class="pg-field-grid">
        <label class="pg-field-label">New Project Name
          <input id="unbound-proj-name" class="pg-input" type="text" placeholder="e.g. cozy-bakery" value="${escapeHtml(newProjectNameDraft)}" />
        </label>
        <label class="pg-field-label">${suggestedParent ? 'Save Inside Folder' : 'Save Inside Folder (Required)'}
          <div class="pg-actions-row" style="width:100%;">
            <input id="unbound-parent-dir" class="pg-input mono" style="flex:1;" type="text" placeholder="Click Browse… or type e.g. ~/Documents/Apps" value="${escapeHtml(newProjectParentDraft)}" />
            <button id="btn-browse-parent" class="pg-btn" type="button">${ICONS.folder} Browse…</button>
          </div>
        </label>
      </div>
      ${renderFolderBrowserWidget('new_parent')}
      <div class="pg-actions-row">
        <button id="btn-create-unbound-proj" class="pg-btn primary" type="button">${ICONS.sparkles} Create Folder &amp; Launch Preview</button>
      </div>
    </div>
  `;

  overlay.innerHTML = `
    <div class="pg-unbound-box">
      ${
        !isUnbound && snapshot.workspace
          ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
               <strong style="font-size:13px;">Choose or Create Project Folder</strong>
               <button id="btn-cancel-folder-overlay" class="pg-btn" type="button">← Back to ${escapeHtml(snapshot.stack.projectName)}</button>
             </div>`
          : ''
      }

      ${
        allowMsg
          ? `<div class="pg-card" style="border-color:rgba(37,99,235,0.35);background:var(--pg-accent-soft);">
               <div class="pg-card-head">
                 <div style="min-width:0;flex:1;">
                   <strong style="font-size:13px;">Working in an Antigravity Chat?</strong>
                   <div class="pg-subtitle">Let this window's chat agent connect its exact project folder automatically in 1 click.</div>
                 </div>
                 <button id="btn-ask-chat-folder" class="pg-btn primary" type="button">${ICONS.sparkles} Detect Folder from Chat</button>
               </div>
             </div>`
          : ''
      }

      ${
        openIdeProjects.length > 0
          ? `<div class="pg-card">
               <div class="pg-card-head">
                 <strong style="font-size:13.5px;">Confirm Folder for This Window</strong>
                 <span class="pg-badge">${openIdeProjects.length} open in Antigravity</span>
               </div>
               <div class="pg-subtitle">Multiple workspaces are open across Antigravity. Click the project that belongs to this window:</div>
               <div style="display:flex;flex-direction:column;gap:6px;">
                 ${openIdeProjects
                   .map(
                     (item) => `
                     <div class="pg-folder-row" style="border:1px solid var(--pg-border);border-radius:8px;">
                       <div style="min-width:0;flex:1;">
                         <div style="font-weight:600;font-size:12.5px;">${escapeHtml(item.projectName)}</div>
                         <div class="pg-subtitle" style="font-family:var(--pg-mono);font-size:10.5px;">${escapeHtml(formatShortFolderPath(item.workspace))}</div>
                       </div>
                       <span class="pg-badge">${escapeHtml(item.framework)}</span>
                       <button class="pg-btn primary" data-open-folder="${escapeHtml(item.workspace)}" type="button">Use Folder</button>
                     </div>
                   `,
                   )
                   .join('')}
               </div>
             </div>`
          : ''
      }

      ${createFirst ? `${createNewCard}${openExistingCard}` : `${openExistingCard}${createNewCard}`}
    </div>
  `;

  const nameInp = document.getElementById('unbound-proj-name') as HTMLInputElement | null;
  const parentInp = document.getElementById('unbound-parent-dir') as HTMLInputElement | null;
  const existInp = document.getElementById('unbound-existing-dir') as HTMLInputElement | null;

  nameInp?.addEventListener('input', () => {
    newProjectNameDraft = nameInp.value;
  });
  parentInp?.addEventListener('input', () => {
    newProjectParentDraft = parentInp.value;
  });
  existInp?.addEventListener('input', () => {
    existingFolderDraft = existInp.value;
  });

  document.getElementById('btn-cancel-folder-overlay')?.addEventListener('click', () => {
    manualFolderOverlayMode = null;
    folderBrowserTarget = null;
    renderUnboundProjectOverlay();
  });

  document.getElementById('btn-browse-existing')?.addEventListener('click', () => {
    if (folderBrowserTarget === 'open_existing') {
      folderBrowserTarget = null;
      renderUnboundProjectOverlay();
      return;
    }
    const startDir =
      existingFolderDraft.trim() ||
      (snapshot?.workspace ? snapshot.workspace : '') ||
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
      if (targetDir) {
        void loadFolderBrowser(targetDir, mode);
      }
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
      if (chosen) {
        await switchWorkspaceFromUi(chosen);
      }
    });
  });

  document.getElementById('btn-create-unbound-proj')?.addEventListener('click', async () => {
    const projName = (nameInp?.value || newProjectNameDraft).trim();
    const parentDir = (parentInp?.value || newProjectParentDraft).trim();
    if (!projName) {
      showToast('Enter a project name first (e.g. my-new-app).');
      return;
    }
    if (!parentDir) {
      showToast('Click Browse… to pick the parent folder where your project should be saved.');
      void loadFolderBrowser(undefined, 'new_parent');
      return;
    }
    const res = await app.callServerTool({
      name: 'app_create_project',
      arguments: { projectName: projName, parentDir },
    });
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
      awaitingChatWorkspaceBind = false;
      applySnapshot(createdSnap, { allowWorkspaceSwitch: true });
      ensureSettingsDraft(true);
      showToast(`Created ${createdSnap.stack.projectName}!`);
      if (canUpdateContext() && createdSnap.workspace) {
        await app.updateModelContext({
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

  document.getElementById('btn-open-existing-dir')?.addEventListener('click', async () => {
    const target = (existInp?.value || existingFolderDraft).trim();
    if (!target) {
      void loadFolderBrowser(undefined, 'open_existing');
      return;
    }
    await switchWorkspaceFromUi(target);
  });

  document.getElementById('btn-ask-chat-folder')?.addEventListener('click', () => {
    awaitingChatWorkspaceBind = true;
    void sendPromptToAgent(
      'Please connect PipeGravity to this conversation\'s active workspace folder by calling `open_pipegravity` with `workspacePath` (or if this chat has no project folder yet, ask me where I want to create it).',
      'Asked chat to connect this window\'s project folder.',
    );
  });
}

function renderTopBarAndPreviewState() {
  if (!snapshot) return;
  const isUnbound = snapshot.workspaceState === 'needs_project_folder';
  $('hdr-project').textContent = isUnbound ? 'New Project' : snapshot.stack.projectName;
  $('hdr-branch').textContent = isUnbound
    ? 'choose folder'
    : snapshot.git.isRepo
      ? snapshot.git.branch
      : 'local';

  $('preview-live-dot').classList.toggle('live', snapshot.preview.running);
  renderUnboundProjectOverlay();

  const srvBtn = $('btn-toggle-server') as HTMLButtonElement;
  const restartBtn = $('btn-restart-server');
  if (snapshot.isPluginRepo && !snapshot.preview.devCommand) {
    srvBtn.textContent = 'Plugin Repo';
    srvBtn.title = 'MCP Plugin / CLI repository (no web preview server needed)';
    srvBtn.disabled = true;
    srvBtn.classList.remove('primary', 'live-state');
    restartBtn.style.display = 'none';
  } else if (snapshot.preview.running) {
    srvBtn.disabled = false;
    srvBtn.textContent = snapshot.preview.managedByPlugin ? '● Live' : '● External';
    srvBtn.title = 'Click to stop preview server';
    srvBtn.classList.remove('primary');
    srvBtn.classList.add('live-state');
    restartBtn.style.display = 'inline-flex';
  } else if (snapshot.preview.starting) {
    srvBtn.disabled = false;
    srvBtn.textContent = 'Starting…';
    srvBtn.title = 'Preview server is starting automatically';
    srvBtn.classList.add('primary');
    srvBtn.classList.remove('live-state');
    restartBtn.style.display = 'inline-flex';
  } else {
    srvBtn.disabled = false;
    srvBtn.innerHTML = `${ICONS.play} <span>Start</span>`;
    srvBtn.title = 'Start preview server';
    srvBtn.classList.add('primary');
    srvBtn.classList.remove('live-state');
    restartBtn.style.display = 'none';
  }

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

  $('publish-run-dot').style.display =
    snapshot.currentRun?.status === 'running' ? 'inline-block' : 'none';
  $('publish-live-dot').style.display =
    snapshot.currentRun?.status !== 'running' &&
    Boolean(snapshot.stack.prodUrl || snapshot.stack.stageUrl)
      ? 'inline-block'
      : 'none';
  $('env-warn-dot').style.display = !snapshot.envDoctor.healthy ? 'inline-block' : 'none';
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
  const res = await app.callServerTool({
    name: 'app_set_workspace',
    arguments: { workspacePath: trimmed },
  });
  if (res.isError) {
    const errText =
      (res.content?.[0] as { text?: string } | undefined)?.text ||
      'Could not open that project folder.';
    showToast(errText);
    return;
  }
  if (res.structuredContent) {
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot;
    projectPopoverOpen = false;
    manualFolderOverlayMode = null;
    folderBrowserTarget = null;
    awaitingChatWorkspaceBind = false;
    applySnapshot(nextSnap, { allowWorkspaceSwitch: true });
    ensureSettingsDraft(true);
    showToast(`Switched to ${nextSnap.stack.projectName}`);
    if (canUpdateContext() && nextSnap.workspace) {
      await app.updateModelContext({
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

function renderProjectPopover() {
  if (!snapshot) return;
  const pop = $('project-popover');
  pop.classList.toggle('open', projectPopoverOpen);
  $('btn-project-menu').classList.toggle('open', projectPopoverOpen);
  if (!projectPopoverOpen) return;

  if (snapshot.workspaceState === 'needs_project_folder') {
    pop.innerHTML = `
      <div style="font-weight:600;font-size:12.5px;">No Project Folder Selected Yet</div>
      <div class="pg-subtitle">Create a new project folder or open an existing folder in the Preview pane below.</div>
    `;
    return;
  }

  const g = snapshot.git;
  pop.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <div style="min-width:0;">
        <div style="display:flex;align-items:center;gap:6px;min-width:0;">
          <span class="pg-logo-dot"></span>
          <strong style="font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(snapshot.stack.projectName)}</strong>
        </div>
        <div class="pg-subtitle" style="font-family:var(--pg-mono);font-size:10.5px;margin-top:2px;">${escapeHtml(formatShortFolderPath(snapshot.workspace))}</div>
      </div>
      <span class="pg-badge">${escapeHtml(snapshot.stack.framework)}</span>
    </div>

    <div class="pg-actions-row">
      <button id="pop-btn-change-folder" class="pg-pill-btn ${snapshot.isPluginRepo ? 'primary' : ''}" type="button">${ICONS.folder} Change Folder…</button>
      <button id="pop-btn-new-project" class="pg-pill-btn" type="button">${ICONS.plus} New Project</button>
    </div>

    <div style="border-top:1px solid var(--pg-border);padding-top:9px;">
      <div style="font-weight:600;font-size:12px;margin-bottom:5px;">
        ${ICONS.branch} Git Branch ${g.isFork ? '<span class="pg-badge">Fork</span>' : ''}
      </div>
      ${
        !g.isRepo
          ? `<div class="pg-subtitle" style="margin-bottom:6px;">Version history isn't enabled on this project yet.</div>
             <button id="pop-btn-go-git" class="pg-btn primary" type="button">Start Version History</button>`
          : `
            ${
              g.localBranches.length > 1
                ? `<select id="pop-branch-select" class="pg-input mono" style="margin-bottom:6px;">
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
          `
      }
    </div>
  `;

  document.getElementById('pop-btn-change-folder')?.addEventListener('click', () => {
    projectPopoverOpen = false;
    renderProjectPopover();
    openDrawer(null);
    setMode('preview');
    manualFolderOverlayMode = 'choose';
    const parentCandidate = snapshot?.workspace
      ? snapshot.workspace.replace(/[\\/][^\\/]+$/, '')
      : snapshot?.suggestedParentDir || undefined;
    void loadFolderBrowser(parentCandidate || undefined, 'open_existing');
  });

  document.getElementById('pop-btn-new-project')?.addEventListener('click', () => {
    projectPopoverOpen = false;
    renderProjectPopover();
    openDrawer(null);
    setMode('preview');
    manualFolderOverlayMode = 'create';
    folderBrowserTarget = null;
    renderUnboundProjectOverlay();
  });

  document.getElementById('pop-btn-go-git')?.addEventListener('click', () => {
    projectPopoverOpen = false;
    renderProjectPopover();
    setMode('publish');
  });

  const brSel = document.getElementById('pop-branch-select') as HTMLSelectElement | null;
  brSel?.addEventListener('change', async () => {
    const res = await callAppTool('app_manage_branch', {
      action: 'switch',
      branchName: brSel.value,
    });
    if (res.structuredContent) {
      projectPopoverOpen = false;
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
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
    const res = await callAppTool('app_manage_branch', {
      action: 'create',
      branchName: target,
    });
    if (res.structuredContent) {
      newBranchDraft = '';
      projectPopoverOpen = false;
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    const br = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)?.branchResult;
    showToast(br?.ok ? br.message || 'Created branch.' : br?.error || 'Failed to create branch.');
  });
}

function renderErrorsUI() {
  const count = capturedErrors.length;
  $('err-count').textContent = String(count);

  const btnErrors = $('btn-errors');
  // Calm UX: hide the Issues pill completely when 0 issues exist!
  btnErrors.style.display = count > 0 ? 'inline-flex' : 'none';
  if (count === 0) errorDrawerOpen = false;

  $('error-drawer').classList.toggle('open', errorDrawerOpen);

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
        ${!g.isRepo ? 'Enable Version History & Safe Checkpoints' : 'Set Your Display Name & Email for Commits'}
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
            ? `<button id="${prefixId}-btn-ask-git" class="pg-btn" type="button">${ICONS.sparkles} Ask Agent to Set Up</button>`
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

function renderShipFlow() {
  if (!snapshot) return;
  const { gates, stageUrl, prodUrl, baseBranch, ecosystem } = snapshot.stack;
  const ospec = snapshot.openspec;
  const g = snapshot.git;
  const run = snapshot.currentRun;
  const isRunning = run?.status === 'running';
  const allowMsg = canSendMessage();
  const container = $('ship-flow-container');

  if (!publishRepoNameDraft) {
    publishRepoNameDraft = snapshot.stack.projectName;
  }

  // Quality tool badges
  const qualityBadges: string[] = [...ecosystem.linters];
  if (ecosystem.unitTest.tool) qualityBadges.push(ecosystem.unitTest.tool);
  if (ecosystem.playwright.configured) qualityBadges.push('Playwright');

  const primaryVerifyStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
  const showSeparateLintBtn = Boolean(
    gates.fastCheck && gates.fullVerify && gates.fastCheck !== gates.fullVerify,
  );
  const dirtyOrUnpushed = g.isRepo && (g.dirtyCount > 0 || g.aheadCount > 0);
  const onDefaultBranch =
    g.branch === g.defaultBranch || g.branch === 'main' || g.branch === 'master';
  const hasDeployConfigured = Boolean(gates.deployStage || gates.deployProd);

  // Console auto-visibility: only open automatically when running, failed, or manually toggled
  const showConsole =
    Boolean(run) &&
    (run?.status === 'running' || run?.status === 'failed' || forceExpandConsole);

  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
      <div>
        <strong style="font-size:13.5px;">Publish &amp; Quality Pipeline</strong>
        <div class="pg-subtitle">Plan specs, run checks, sync GitHub, and deploy your app live.</div>
      </div>
      <button id="btn-back-to-preview" class="pg-btn" type="button">← Back to Preview</button>
    </div>

    <!-- STEP 1: OPENSPEC (SPEC-DRIVEN ALIGNMENT) -->
    <div class="pg-card">
      <div class="pg-card-head">
        <span class="pg-card-title">
          <span class="pg-step-num">1</span>
          Plan &amp; Specs
        </span>
        <div class="pg-actions-row">
          ${
            ospec.initialized
              ? `<span class="pg-badge success">OpenSpec · ${ospec.specsCount} spec${ospec.specsCount === 1 ? '' : 's'}</span>`
              : `<span class="pg-badge">Optional · OpenSpec</span>`
          }
          ${renderStepPill('Spec', snapshot.steps.openspec_validate)}
        </div>
      </div>

      ${
        ospec.initialized
          ? ospec.activeChanges.length > 0
            ? ospec.activeChanges
                .map((ch) => {
                  const pct =
                    ch.tasksTotal > 0 ? Math.round((ch.tasksDone / ch.tasksTotal) * 100) : 0;
                  return `
                  <div class="pg-subcard">
                    <div class="pg-card-head">
                      <strong style="font-size:12.5px;">${escapeHtml(ch.title)}</strong>
                      <span class="pg-badge">${ch.tasksTotal > 0 ? `${ch.tasksDone}/${ch.tasksTotal} tasks` : escapeHtml(ch.id)}</span>
                    </div>
                    ${
                      ch.tasksTotal > 0
                        ? `<div class="pg-progress-track"><div class="pg-progress-fill" style="width:${pct}%"></div></div>`
                        : ''
                    }
                    <div class="pg-actions-row">
                      ${ch.proposalUri ? `<button class="pg-file-chip" data-file-uri="${escapeHtml(ch.proposalUri)}" type="button">proposal.md</button>` : ''}
                      ${ch.designUri ? `<button class="pg-file-chip" data-file-uri="${escapeHtml(ch.designUri)}" type="button">design.md</button>` : ''}
                      ${ch.tasksUri ? `<button class="pg-file-chip" data-file-uri="${escapeHtml(ch.tasksUri)}" type="button">tasks.md</button>` : ''}
                      ${
                        allowMsg && ch.tasksDone < ch.tasksTotal
                          ? `<button class="pg-btn primary" data-build-spec="${escapeHtml(ch.id)}" type="button">${ICONS.sparkles} Build Remaining Tasks</button>`
                          : ''
                      }
                    </div>
                  </div>
                `;
                })
                .join('')
            : `<div class="pg-subtitle">All OpenSpec changes are complete. Start a new spec proposal before your next feature.</div>`
          : `<div class="pg-subtitle">Align on features before coding with lightweight <code>openspec/</code> proposals &amp; task checklists.</div>`
      }

      <div class="pg-actions-row">
        ${
          allowMsg
            ? `<button id="btn-new-openspec" class="pg-btn" type="button">${ICONS.sparkles} ${ospec.initialized ? 'New Feature Spec' : 'Plan Feature with OpenSpec'}</button>`
            : ''
        }
        ${
          ospec.initialized && ospec.validateCommand
            ? `<button class="pg-btn" data-run-step="openspec_validate" ${isRunning ? 'disabled' : ''} type="button">Validate Specs</button>`
            : ''
        }
      </div>
    </div>

    <!-- STEP 2: UNIFIED QUALITY, LINT & PLAYWRIGHT -->
    <div class="pg-card">
      <div class="pg-card-head">
        <span class="pg-card-title">
          <span class="pg-step-num">2</span>
          Check Quality &amp; Browser Tests
        </span>
        <div class="pg-actions-row">
          ${qualityBadges.map((b) => `<span class="pg-badge">${escapeHtml(b)}</span>`).join('')}
        </div>
      </div>

      <div class="pg-subtitle">Runs ${qualityBadges.length > 0 ? escapeHtml(qualityBadges.join(', ')) : 'lint, type, and build checks'} with zero AI token cost.</div>

      <div class="pg-actions-row">
        ${
          primaryVerifyStep
            ? `<button class="pg-btn primary" data-run-step="${primaryVerifyStep}" ${isRunning ? 'disabled' : ''} type="button">${ICONS.check} Verify App</button>`
            : ''
        }
        ${
          showSeparateLintBtn
            ? `<button class="pg-btn" data-run-step="fast_check" ${isRunning ? 'disabled' : ''} type="button">Quick Lint</button>`
            : ''
        }
        ${
          gates.e2eTest
            ? `<button class="pg-btn" data-run-step="e2e_test" ${isRunning ? 'disabled' : ''} type="button">${ICONS.play} Playwright E2E</button>`
            : allowMsg
              ? `<button id="btn-add-playwright" class="pg-btn" type="button">${ICONS.sparkles} Add Playwright Smoke Test</button>`
              : ''
        }
        ${
          ecosystem.playwright.reportUri
            ? `<button class="pg-file-chip" data-file-uri="${escapeHtml(ecosystem.playwright.reportUri)}" type="button">Playwright Report</button>`
            : ''
        }
      </div>

      <div class="pg-actions-row">
        ${renderStepPill('Lint', snapshot.steps.fast_check)}
        ${renderStepPill('Verify', snapshot.steps.full_verify)}
        ${renderStepPill('Playwright', snapshot.steps.e2e_test)}
        ${
          run && !showConsole
            ? `<button id="btn-toggle-log" class="pg-file-chip" type="button">Show output</button>`
            : ''
        }
      </div>

      ${
        showConsole && run
          ? `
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
                  ? `<button id="btn-send-failure" class="pg-pill-btn" type="button">${ICONS.sparkles} Fix in Chat</button>
                     <button id="btn-quiet-failure" class="pg-pill-btn primary" type="button" title="Fix quietly in a background thread">${ICONS.zap} Quiet Fix</button>`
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
      `
          : ''
      }
    </div>

    <!-- STEP 3: GITHUB SAVE, BRANCHES, FORKS & PULL REQUESTS -->
    <div class="pg-card">
      <div class="pg-card-head">
        <span class="pg-card-title">
          <span class="pg-step-num">3</span>
          GitHub &amp; Collaboration
        </span>
        <div class="pg-actions-row">
          <span class="pg-badge">${ICONS.shield} Secret-Safe</span>
          ${g.isRepo ? `<span class="pg-badge">${ICONS.branch} ${escapeHtml(g.branch)}</span>` : ''}
          ${renderStepPill('Sync', snapshot.steps.git_sync)}
        </div>
      </div>

      ${renderGitInitOrIdentityBlock('ship')}

      ${
        g.isRepo
          ? `
        <div class="pg-actions-row">
          <input id="commit-msg-input" class="pg-input" style="flex:1;min-width:160px;" type="text" placeholder="What changed? (e.g. responsive pricing cards)" value="${escapeHtml(commitMessageDraft)}" />
          <button id="btn-git-sync" class="pg-btn primary" ${isRunning ? 'disabled' : ''} type="button">
            ${g.remoteUrl ? '⬆ Save &amp; Sync' : 'Save Commit'}
          </button>
        </div>

        <div class="pg-actions-row">
          ${
            !g.remoteUrl
              ? `<button id="btn-toggle-publish" class="pg-btn" type="button">${ICONS.github} Connect &amp; Publish to GitHub</button>`
              : `
                <button id="btn-toggle-pr" class="pg-btn" type="button">${ICONS.branch} Pull Request</button>
                ${
                  g.isFork
                    ? `<button id="btn-sync-upstream" class="pg-btn" ${isRunning ? 'disabled' : ''} type="button">Sync Upstream</button>`
                    : `<button id="btn-fork-repo" class="pg-btn" title="Fork someone else's repo to your GitHub in 1 click" type="button">Fork to My GitHub</button>`
                }
              `
          }
          <button id="btn-quick-branch" class="pg-btn" type="button">+ Branch</button>
          ${
            !g.ghAuthenticated && allowMsg
              ? `<button id="btn-ask-gh-auth" class="pg-btn" type="button">${ICONS.sparkles} Connect GitHub in Chat</button>`
              : ''
          }
          ${
            mergeConflictHint && allowMsg
              ? `<button id="btn-ask-merge-help" class="pg-btn primary" type="button">${ICONS.sparkles} Resolve Merge with Agent</button>`
              : ''
          }
        </div>

        ${
          showPublishForm && !g.remoteUrl
            ? `
          <div class="pg-subcard">
            <div class="pg-field-grid">
              <label class="pg-field-label">GitHub Repository Name
                <input id="pub-repo-name" class="pg-input mono" type="text" value="${escapeHtml(publishRepoNameDraft)}" />
              </label>
              <label class="pg-field-label">Visibility
                <select id="pub-repo-vis" class="pg-input">
                  <option value="private" ${publishVisibilityDraft === 'private' ? 'selected' : ''}>Private (Only you &amp; collaborators)</option>
                  <option value="public" ${publishVisibilityDraft === 'public' ? 'selected' : ''}>Public (Open source)</option>
                </select>
              </label>
            </div>
            <div class="pg-actions-row">
              <button id="btn-confirm-publish" class="pg-btn primary" ${!g.ghAuthenticated || isRunning ? 'disabled' : ''} type="button">Create Repo &amp; Sync</button>
              ${!g.ghAuthenticated ? `<span class="pg-subtitle">Sign in to GitHub first using "Connect GitHub in Chat".</span>` : ''}
            </div>
          </div>`
            : ''
        }

        ${
          showPrForm && g.remoteUrl
            ? `
          <div class="pg-subcard">
            <div class="pg-subtitle">
              ${
                onDefaultBranch
                  ? `PipeGravity will automatically create a safe feature branch off <code>${escapeHtml(g.branch)}</code> for this PR.`
                  : `Opening PR from <code>${escapeHtml(g.branch)}</code> into <code>${escapeHtml(baseBranch || g.defaultBranch)}</code>.`
              }
            </div>
            <div class="pg-field-grid">
              <input id="pr-title-input" class="pg-input" type="text" placeholder="Pull Request title (e.g. Add checkout summary)" value="${escapeHtml(prTitleDraft)}" />
              <input id="pr-branch-input" class="pg-input mono" type="text" placeholder="${onDefaultBranch ? 'Branch name (auto: feat/...)' : escapeHtml(g.branch)}" value="${escapeHtml(prBranchDraft)}" />
              <div class="pg-actions-row">
                <select id="pr-mode-select" class="pg-input" style="flex:1;">
                  <option value="draft" ${prDraftMode ? 'selected' : ''}>Draft PR (Early feedback)</option>
                  <option value="ready" ${!prDraftMode ? 'selected' : ''}>Ready for Review PR</option>
                </select>
                ${
                  g.isFork
                    ? `<select id="pr-target-select" class="pg-input" style="flex:1;">
                        <option value="upstream" ${prTargetRepoDraft === 'upstream' ? 'selected' : ''}>Target: Upstream Original Repo</option>
                        <option value="origin" ${prTargetRepoDraft === 'origin' ? 'selected' : ''}>Target: My Fork</option>
                      </select>`
                    : ''
                }
              </div>
            </div>
            <div class="pg-actions-row">
              <button id="btn-create-pr" class="pg-btn primary" ${!g.ghAuthenticated || isRunning ? 'disabled' : ''} type="button">
                ${prDraftMode ? 'Create Draft PR' : 'Create Pull Request'}
              </button>
            </div>
          </div>`
            : ''
        }
      `
          : ''
      }
    </div>

    <!-- STEP 4: PUBLISH LIVE (GOOGLE CLOUD · FIREBASE · AGNOSTIC CLOUD) -->
    <div class="pg-card" id="ship-publish-card">
      <div class="pg-card-head">
        <span class="pg-card-title">
          <span class="pg-step-num">4</span>
          Publish to Cloud
        </span>
        <div class="pg-actions-row">
          ${
            ecosystem.cloud.providerLabel
              ? `<span class="pg-badge success">${ICONS.cloud} ${escapeHtml(ecosystem.cloud.providerLabel)}</span>`
              : `<span class="pg-badge">${ICONS.cloud} Choose Cloud</span>`
          }
          ${ecosystem.cloud.backends.map((b) => `<span class="pg-badge">${escapeHtml(b)}</span>`).join('')}
        </div>
      </div>

      ${
        hasDeployConfigured
          ? `
        ${
          dirtyOrUnpushed
            ? `<div class="pg-warn-banner">You have unsaved changes (${g.dirtyCount} edited, ${g.aheadCount} unpushed). Save &amp; Sync in Step 3 before publishing live.</div>`
            : ''
        }

        ${
          gates.deployStage || stageUrl
            ? `
          <div class="pg-subcard">
            <div class="pg-card-head">
              <strong style="font-size:12.5px;">Staging / Preview Channel</strong>
              ${renderStepPill('Preview', snapshot.steps.deploy_stage)}
            </div>
            <div class="pg-actions-row">
              ${
                gates.deployStage
                  ? `<button class="pg-btn" data-run-step="deploy_stage" ${isRunning ? 'disabled' : ''} type="button">Deploy Preview</button>`
                  : ''
              }
              ${
                gates.deployStageFast
                  ? `<button class="pg-btn" data-run-step="deploy_stage_fast" ${isRunning ? 'disabled' : ''} type="button">Fast Preview</button>`
                  : ''
              }
              ${
                gates.stageE2e && stageUrl
                  ? `<button class="pg-btn" data-run-step="stage_e2e" ${isRunning ? 'disabled' : ''} type="button">Test Preview (Playwright)</button>`
                  : ''
              }
              ${
                stageUrl
                  ? `<button class="pg-btn" data-open-url="${escapeHtml(stageUrl)}" type="button">Open Preview ${ICONS.external}</button>`
                  : ''
              }
            </div>
          </div>`
            : ''
        }

        <div class="pg-subcard">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">Live Production</strong>
            ${renderStepPill('Production', snapshot.steps.deploy_prod)}
          </div>
          ${
            pendingProdAction
              ? `
            <div class="pg-confirm-box">
              <span>Confirm live <strong>${pendingProdAction === 'deploy_prod' ? 'Production Publish' : 'Production Rollback'}</strong>?</span>
              <div class="pg-actions-row">
                <button id="btn-confirm-prod" class="pg-btn danger" type="button">Confirm Live</button>
                <button id="btn-cancel-prod" class="pg-btn" type="button">Cancel</button>
              </div>
            </div>`
              : `
            <div class="pg-actions-row">
              ${
                gates.deployProd
                  ? `<button id="btn-req-prod" class="pg-btn primary" ${isRunning ? 'disabled' : ''} type="button">Publish Live</button>`
                  : ''
              }
              ${
                gates.rollbackProd
                  ? `<button id="btn-req-rollback" class="pg-btn danger" ${isRunning ? 'disabled' : ''} type="button">Rollback</button>`
                  : ''
              }
              ${
                prodUrl
                  ? `<button class="pg-btn" data-open-url="${escapeHtml(prodUrl)}" type="button">Open Live App ${ICONS.external}</button>`
                  : ''
              }
            </div>`
          }
        </div>
      `
          : `
        <div class="pg-subtitle">Connect a hosting target in one click with Antigravity, or configure any custom deploy script in Settings.</div>
        <div class="pg-provider-grid">
          <div class="pg-provider-tile">
            <div>
              <strong style="font-size:12.5px;">Google Cloud Run</strong>
              <div class="pg-subtitle">Deploy full-stack web apps, APIs &amp; containers${ecosystem.cloud.gcloud.projectId ? ` (${escapeHtml(ecosystem.cloud.gcloud.projectId)})` : ''}.</div>
            </div>
            <button id="btn-setup-cloudrun" class="pg-btn primary" type="button">${ICONS.sparkles} Set Up Cloud Run</button>
          </div>

          <div class="pg-provider-tile">
            <div>
              <strong style="font-size:12.5px;">Firebase Hosting</strong>
              <div class="pg-subtitle">Instant preview channels &amp; global CDN for web apps.</div>
            </div>
            <button id="btn-setup-firebase" class="pg-btn primary" type="button">${ICONS.sparkles} Set Up Firebase</button>
          </div>

          <div class="pg-provider-tile">
            <div>
              <strong style="font-size:12.5px;">Custom / Other Cloud</strong>
              <div class="pg-subtitle">Vercel, Cloudflare, Netlify, Fly.io, or custom CLI.</div>
            </div>
            <button id="btn-setup-custom-cloud" class="pg-btn" type="button">${ICONS.settings} Configure Manually</button>
          </div>
        </div>
      `
      }
    </div>
  `;

  bindGitInitBlock('ship');

  document.getElementById('btn-back-to-preview')?.addEventListener('click', () => {
    openDrawer(null);
    setMode('preview');
  });

  // File chips
  container.querySelectorAll('[data-file-uri]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = (btn as HTMLElement).dataset.fileUri || '';
      void openWorkspaceFile(u);
    });
  });

  // OpenSpec prompts
  container.querySelectorAll('[data-build-spec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const changeId = (btn as HTMLElement).dataset.buildSpec || '';
      const prompt = `Please read the OpenSpec change proposal and checklist under \`${ospec.dirName || 'openspec'}/changes/${changeId}/\` in \`${snapshot?.workspace || ''}\`, implement the remaining unchecked tasks cleanly, and check them off as you verify them.`;
      void sendPromptToAgent(prompt, `Asked agent to build OpenSpec change "${changeId}".`);
    });
  });

  document.getElementById('btn-new-openspec')?.addEventListener('click', () => {
    const prompt = ospec.initialized
      ? `Let's plan a new feature using OpenSpec in \`${snapshot?.workspace || ''}\`. Ask me what I want to build, then create a clean proposal and step-by-step \`tasks.md\` checklist under \`${ospec.dirName || 'openspec'}/changes/\` before writing code.`
      : `Please set up a lightweight \`openspec/\` specification structure (following Fission-AI/OpenSpec conventions: \`openspec/specs/\` and \`openspec/changes/\`) in \`${snapshot?.workspace || ''}\` and help me draft a clear proposal + task checklist for my next feature.`;
    void sendPromptToAgent(prompt, 'Started OpenSpec planning in chat.');
  });

  document.getElementById('btn-add-playwright')?.addEventListener('click', () => {
    const prompt = `Please set up Playwright (\`@playwright/test\` + \`playwright.config.ts\`) in \`${snapshot?.workspace || ''}\` with a fast smoke test covering the main user flow, and verify it passes.`;
    void sendPromptToAgent(prompt, 'Asked agent to add Playwright E2E smoke tests.');
  });

  // Step runners
  container.querySelectorAll('[data-run-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const step = (btn as HTMLElement).dataset.runStep || '';
      void triggerStep(step, false);
    });
  });

  container.querySelectorAll('[data-open-url]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const u = (btn as HTMLElement).dataset.openUrl || '';
      void openUrlOrPane(u);
    });
  });

  // Console log toggles & actions
  document.getElementById('btn-toggle-log')?.addEventListener('click', () => {
    forceExpandConsole = true;
    renderShipFlow();
  });
  document.getElementById('btn-hide-log')?.addEventListener('click', () => {
    forceExpandConsole = false;
    renderShipFlow();
  });
  document.getElementById('btn-stop-run')?.addEventListener('click', async () => {
    const res = await callAppTool('app_cancel_run');
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
  });
  const sendRunFailureToAgent = async (background: boolean) => {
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

  document.getElementById('btn-send-failure')?.addEventListener('click', () => {
    void sendRunFailureToAgent(false);
  });
  document.getElementById('btn-quiet-failure')?.addEventListener('click', () => {
    void sendRunFailureToAgent(true);
  });

  // GitHub controls
  const commitInput = document.getElementById('commit-msg-input') as HTMLInputElement | null;
  commitInput?.addEventListener('input', () => {
    commitMessageDraft = commitInput.value;
  });

  document.getElementById('btn-git-sync')?.addEventListener('click', () => {
    void triggerStep('git_sync', false, commitMessageDraft);
  });

  document.getElementById('btn-quick-branch')?.addEventListener('click', () => {
    projectPopoverOpen = true;
    renderProjectPopover();
  });

  document.getElementById('btn-ask-gh-auth')?.addEventListener('click', () => {
    const prompt = `Please check if GitHub CLI (\`gh\`) is installed and walk me through signing into GitHub so I can sync repositories, fork projects, and open Pull Requests in PipeGravity.`;
    void sendPromptToAgent(prompt, 'Asked agent to help connect GitHub.');
  });

  document.getElementById('btn-ask-merge-help')?.addEventListener('click', () => {
    const prompt = `My branch \`${g.branch}\` in \`${snapshot?.workspace || ''}\` had overlapping edits when syncing with upstream. Please help merge the latest upstream changes cleanly without losing my work.`;
    mergeConflictHint = false;
    void sendPromptToAgent(prompt, 'Asked agent to help merge upstream changes.');
  });

  document.getElementById('btn-toggle-publish')?.addEventListener('click', () => {
    showPublishForm = !showPublishForm;
    renderShipFlow();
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
    const cRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)
      ?.collabResult;
    showToast(cRes?.ok ? cRes.message || 'Published to GitHub!' : cRes?.error || 'Publish failed.');
    if (cRes?.ok && cRes.repoUrl) void openUrlOrPane(cRes.repoUrl);
  });

  document.getElementById('btn-fork-repo')?.addEventListener('click', async () => {
    showToast('Forking repository to your GitHub…');
    const res = await callAppTool('app_github_collab', { action: 'fork_repo' });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    const cRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)
      ?.collabResult;
    showToast(cRes?.ok ? cRes.message || 'Forked repository!' : cRes?.error || 'Fork failed.');
  });

  document.getElementById('btn-sync-upstream')?.addEventListener('click', async () => {
    showToast('Syncing with upstream…');
    const res = await callAppTool('app_github_collab', { action: 'sync_upstream' });
    const nextSnap = res.structuredContent as unknown as PipeGravitySnapshot | undefined;
    mergeConflictHint = Boolean(nextSnap?.collabResult?.conflictDetected);
    if (nextSnap) applySnapshot(nextSnap);
    showToast(
      nextSnap?.collabResult?.ok
        ? nextSnap.collabResult.message || 'Synced with upstream!'
        : nextSnap?.collabResult?.error || 'Upstream sync failed.',
    );
  });

  document.getElementById('btn-toggle-pr')?.addEventListener('click', () => {
    showPrForm = !showPrForm;
    renderShipFlow();
  });

  const prBranchInput = document.getElementById('pr-branch-input') as HTMLInputElement | null;
  prBranchInput?.addEventListener('input', () => {
    prBranchDraft = prBranchInput.value;
  });
  const prTitleInput = document.getElementById('pr-title-input') as HTMLInputElement | null;
  prTitleInput?.addEventListener('input', () => {
    prTitleDraft = prTitleInput.value;
  });
  const prModeSelect = document.getElementById('pr-mode-select') as HTMLSelectElement | null;
  prModeSelect?.addEventListener('change', () => {
    prDraftMode = prModeSelect.value !== 'ready';
    renderShipFlow();
  });
  const prTargetSelect = document.getElementById('pr-target-select') as HTMLSelectElement | null;
  prTargetSelect?.addEventListener('change', () => {
    prTargetRepoDraft = prTargetSelect.value === 'origin' ? 'origin' : 'upstream';
  });

  document.getElementById('btn-create-pr')?.addEventListener('click', async () => {
    const res = await callAppTool('app_create_pr', {
      branchName: prBranchDraft,
      draft: prDraftMode,
      targetRepo: g.isFork ? prTargetRepoDraft : 'origin',
      commitMessage: commitMessageDraft || prTitleDraft,
      prTitle: prTitleDraft || commitMessageDraft,
    });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    const prRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)
      ?.draftPrResult;
    if (prRes?.ok && prRes.prUrl) {
      showPrForm = false;
      renderShipFlow();
      showToast(`Opened Pull Request: ${prRes.prUrl}`);
      void openUrlOrPane(prRes.prUrl);
    } else if (prRes?.error) {
      showToast(prRes.error);
    }
  });

  // Cloud setup quick tiles & production confirmation
  document.getElementById('btn-setup-cloudrun')?.addEventListener('click', () => {
    const prompt = `Please help me configure Google Cloud Run deployment (staging preview + production) for \`${snapshot?.workspace || ''}\`, and wire the commands & URLs into PipeGravity via \`configure_pipegravity\`.`;
    void sendPromptToAgent(prompt, 'Asked agent to set up Google Cloud Run.');
  });

  document.getElementById('btn-setup-firebase')?.addEventListener('click', () => {
    const prompt = `Please help me set up Firebase Hosting (or Firebase App Hosting if SSR) with preview channels and live deployment for \`${snapshot?.workspace || ''}\`, and wire it into PipeGravity via \`configure_pipegravity\`.`;
    void sendPromptToAgent(prompt, 'Asked agent to set up Firebase Hosting.');
  });

  document.getElementById('btn-setup-custom-cloud')?.addEventListener('click', () => {
    openDrawer('settings');
  });

  document.getElementById('btn-req-prod')?.addEventListener('click', () => {
    pendingProdAction = 'deploy_prod';
    renderShipFlow();
  });
  document.getElementById('btn-req-rollback')?.addEventListener('click', () => {
    pendingProdAction = 'rollback_prod';
    renderShipFlow();
  });
  document.getElementById('btn-cancel-prod')?.addEventListener('click', () => {
    pendingProdAction = null;
    renderShipFlow();
  });
  document.getElementById('btn-confirm-prod')?.addEventListener('click', () => {
    const act = pendingProdAction;
    pendingProdAction = null;
    if (act) void triggerStep(act, true);
  });

  const pre = document.getElementById('console-pre');
  if (pre) pre.scrollTop = pre.scrollHeight;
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

function renderHistoryDrawer() {
  if (!snapshot) return;
  const body = $('drawer-history-body');

  body.innerHTML = `
    ${renderGitInitOrIdentityBlock('hist')}

    <div class="pg-subcard">
      <div style="font-weight:600;font-size:12.5px;">Save Checkpoint</div>
      <div class="pg-actions-row">
        <input id="cp-msg-input" class="pg-input" style="flex:1;" type="text" placeholder="Label (e.g. working hero layout)..." />
        <button id="btn-save-cp" class="pg-btn primary" ${!snapshot.git.isRepo ? 'disabled' : ''} type="button">Save</button>
      </div>
      ${
        snapshot.git.changedFiles.length > 0
          ? `<div class="pg-actions-row">
              ${snapshot.git.changedFiles
                .slice(0, 10)
                .map(
                  (f) =>
                    `<button class="pg-file-chip" data-file-uri="${escapeHtml(f.fileUri)}" type="button">${escapeHtml(f.status)} ${escapeHtml(f.file)}</button>`,
                )
                .join('')}
            </div>`
          : ''
      }
    </div>

    ${
      checkpoints.length === 0 && snapshot.git.isRepo
        ? `<div class="pg-subtitle">No commits yet — save your first checkpoint above.</div>`
        : ''
    }

    ${checkpoints
      .map(
        (cp) => `
      <div class="pg-subcard">
        <div class="pg-card-head">
          <div>
            <span class="pg-badge">${escapeHtml(cp.shortHash)}</span>
            <strong style="margin-left:4px;font-size:12.5px;">${escapeHtml(cp.subject)}</strong>
          </div>
          <span class="pg-subtitle">${escapeHtml(cp.relativeTime)}</span>
        </div>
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
            : ''
        }
        ${
          pendingRestore && pendingRestore.hash === cp.hash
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
    `,
      )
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
      stageUrl: s.stageUrl,
      prodUrl: s.prodUrl,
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

function captureCurrentConfigSubtabInputs() {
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
  const stgCmd = readInput('set-g-stage');
  if (stgCmd !== null) settingsDraft.deployStage = stgCmd;
  const stgFast = readInput('set-g-stage-fast');
  if (stgFast !== null) settingsDraft.deployStageFast = stgFast;
  const prdCmd = readInput('set-g-prod');
  if (prdCmd !== null) settingsDraft.deployProd = prdCmd;
  const rbCmd = readInput('set-g-rollback');
  if (rbCmd !== null) settingsDraft.rollbackProd = rbCmd;
  const syncCmd = readInput('set-g-sync');
  if (syncCmd !== null) settingsDraft.gitSync = syncCmd;
}

function renderSettingsDrawer() {
  if (!snapshot) return;
  const s = snapshot.stack;
  const ed = snapshot.envDoctor;
  const body = $('drawer-settings-body');
  const repoUrl = snapshot.upstreamRepoUrl || 'https://github.com/rbaccaro/pipegravity';

  (['config', 'support', 'about'] as const).forEach((t) => {
    const btn = document.getElementById(`set-tab-${t}`);
    if (btn) {
      const isAct = t === settingsTab;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    }
  });

  if (settingsTab === 'about') {
    body.innerHTML = `
      <div class="pg-subcard">
        <div class="pg-card-head">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="pg-logo-dot" style="width:14px;height:14px;border-radius:4px;"></span>
            <strong style="font-size:14px;">PipeGravity</strong>
            <span class="pg-badge">v0.2.4</span>
          </div>
          <span class="pg-badge success">AGPL-3.0-only</span>
        </div>
        <div class="pg-subtitle">
          Friendly visual Live Preview, point-and-click UI selector, OpenSpec planner, Lint &amp; Playwright browser checks, safe GitHub collaboration, and Google Cloud / Firebase publishing for Google Antigravity.
        </div>
        <div class="pg-actions-row">
          <button class="pg-btn primary" data-ext-url="${escapeHtml(repoUrl)}" type="button">${ICONS.github} GitHub Repository ↗</button>
          <button class="pg-btn" data-ext-url="${escapeHtml(`${repoUrl}/releases`)}" type="button">Releases ↗</button>
        </div>
      </div>

      <div class="pg-subcard">
        <strong style="font-size:12.5px;">Trust &amp; Privacy Guarantees</strong>
        <div class="pg-kv-list">
          <div class="pg-kv-row">
            <span class="pg-subtitle">Runtime Dependencies</span>
            <strong>0 (Pure Node.js &gt;= 20)</strong>
          </div>
          <div class="pg-kv-row">
            <span class="pg-subtitle">Preview &amp; Proxy</span>
            <strong>127.0.0.1 Local-Only</strong>
          </div>
          <div class="pg-kv-row">
            <span class="pg-subtitle">Secrets &amp; .env Safety</span>
            <strong>Names Only · Zero Secret Reads</strong>
          </div>
          <div class="pg-kv-row">
            <span class="pg-subtitle">Created By</span>
            <button class="pg-file-chip" data-ext-url="https://github.com/rbaccaro" type="button">Renato Baccaro (@rbaccaro) ↗</button>
          </div>
        </div>
      </div>

      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">License · GNU AGPLv3</strong>
          <span class="pg-badge">${ICONS.shield} Your Code Stays Yours</span>
        </div>
        <div class="pg-subtitle">
          Using PipeGravity to build, preview, test, or publish your apps <strong>never</strong> affects your own project's license. Improvements to PipeGravity itself stay open-source under GNU AGPLv3.
        </div>
        <div class="pg-actions-row">
          <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/blob/main/LICENSE`)}" type="button">LICENSE ↗</button>
          <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/blob/main/CONTRIBUTING.md`)}" type="button">CONTRIBUTING ↗</button>
          <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/blob/main/CHANGELOG.md`)}" type="button">CHANGELOG ↗</button>
        </div>
      </div>
    `;

    body.querySelectorAll('[data-ext-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const u = (btn as HTMLElement).dataset.extUrl || '';
        if (u) void openUrlOrPane(u);
      });
    });
    return;
  }

  if (settingsTab === 'support') {
    const allowMsg = canSendMessage();
    const diagCount = snapshot.diagnostics?.totalCount || 0;

    body.innerHTML = `
      <div class="pg-subtabs" role="tablist" aria-label="Support mode">
        <button class="pg-subtab-btn ${supportSubtab === 'report' ? 'active' : ''}" data-support-subtab="report" type="button">
          ${ICONS.message} Report / Idea (Issue)
        </button>
        <button class="pg-subtab-btn ${supportSubtab === 'pr' ? 'active' : ''}" data-support-subtab="pr" type="button">
          ${ICONS.branch} Submit Fix (PR)
        </button>
      </div>

      ${
        supportSubtab === 'report'
          ? `
        <div class="pg-subcard">
          <div class="pg-subtitle">
            No code needed! Share an idea, report a bug, or ask a question on <strong>GitHub</strong> — our maintainer &amp; builder agent triage, test, and ship approved improvements in the next release.
          </div>

          <div class="pg-choice-pills" role="group" aria-label="Feedback type">
            <button class="pg-choice-pill ${reportKindDraft === 'feature' ? 'active' : ''}" data-report-kind="feature" type="button">${ICONS.sparkles} Feature</button>
            <button class="pg-choice-pill ${reportKindDraft === 'bug' ? 'active' : ''}" data-report-kind="bug" type="button">${ICONS.alert} Bug</button>
            <button class="pg-choice-pill ${reportKindDraft === 'discussion' ? 'active' : ''}" data-report-kind="discussion" type="button">${ICONS.message} Question</button>
          </div>

          <textarea id="evolve-prompt-input" class="pg-textarea" placeholder="${
            reportKindDraft === 'discussion'
              ? 'Ask any question about using PipeGravity, GitHub branches, or Cloud publishing...'
              : reportKindDraft === 'bug'
                ? 'What happened, and what did you expect instead?'
                : 'What workflow, framework, or improvement would help you build faster?'
          }">${escapeHtml(evolvePromptDraft)}</textarea>

          <div class="pg-actions-row">
            ${
              reportKindDraft === 'discussion'
                ? `<button id="btn-open-discussion-draft" class="pg-btn primary" type="button">${ICONS.github} Ask on GitHub Discussions ↗</button>`
                : `<button id="btn-preview-proposal" class="pg-btn primary" type="button">${ICONS.github} Preview &amp; Open GitHub Issue</button>`
            }
            <button class="pg-btn" data-ext-url="${escapeHtml(
              reportKindDraft === 'discussion'
                ? `${repoUrl}/discussions`
                : `${repoUrl}/issues`,
            )}" type="button">Browse GitHub ↗</button>
          </div>

          ${
            proposalPreviewCache
              ? `
            <div class="pg-details" style="display:flex;flex-direction:column;gap:8px;">
              <div style="font-weight:600;font-size:12px;">Sanitized GitHub Issue Preview (Zero Secrets / Local Paths):</div>
              <pre class="pg-error-stack" style="max-height:140px;">${escapeHtml(`# ${proposalPreviewCache.title}\n\n${proposalPreviewCache.body}`)}</pre>
              <div class="pg-actions-row">
                <button id="btn-confirm-upstream-issue" class="pg-btn primary" type="button">${ICONS.github} Submit Issue on GitHub ↗</button>
                <button id="btn-close-proposal" class="pg-btn" type="button">Cancel</button>
              </div>
            </div>`
              : ''
          }
        </div>
      `
          : `
        <div class="pg-subcard">
          <div class="pg-card-head">
            <strong style="font-size:12.5px;">Collaborative Source Fix → GitHub PR</strong>
            <span class="pg-badge">Agnostic &amp; Human-Reviewed</span>
          </div>
          <div class="pg-subtitle">
            <strong>How collaborative builds work:</strong>
            <br/>1. Build a reusable, project-agnostic improvement + pass <code>npm run verify</code>.
            <br/>2. Open a <strong>Draft Pull Request</strong> on <code>rbaccaro/pipegravity</code>.
            <br/>3. Automated 6-OS CI runs &amp; the maintainer human-tests before releasing.
          </div>

          <textarea id="evolve-prompt-input" class="pg-textarea" placeholder="Describe the agnostic fix or tool connector to build and submit as a Pull Request...">${escapeHtml(evolvePromptDraft)}</textarea>

          <div class="pg-actions-row">
            ${
              allowMsg
                ? `<button id="btn-evolve-source-pr" class="pg-btn primary" type="button" title="Fork rbaccaro/pipegravity, verify npm run verify, update locally &amp; open a Draft PR">${ICONS.sparkles} Build Fix &amp; Open Draft PR</button>
                   <button id="btn-evolve-local" class="pg-btn" type="button" title="Test quietly on your local copy first">${ICONS.zap} Test Locally</button>`
                : ''
            }
            <button class="pg-btn ${allowMsg ? '' : 'primary'}" data-ext-url="${escapeHtml(`${repoUrl}/compare`)}" type="button">${ICONS.github} Open PR on GitHub ↗</button>
          </div>
        </div>
      `
      }

      <div class="pg-actions-row" style="justify-content:space-between;padding:2px 2px 0;">
        <button class="pg-file-chip" data-ext-url="${escapeHtml(`${repoUrl}/security/advisories/new`)}" type="button">${ICONS.shield} Private Security Report ↗</button>
        ${
          diagCount > 0
            ? `<button id="btn-clear-diagnostics" class="pg-file-chip" type="button" title="Clear local sanitized diagnostic log">Clear Diagnostics (${diagCount})</button>`
            : `<span class="pg-subtitle" style="font-size:11px;">0 local errors logged</span>`
        }
      </div>
    `;

    body.querySelectorAll('[data-ext-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const u = (btn as HTMLElement).dataset.extUrl || '';
        if (u) void openUrlOrPane(u);
      });
    });

    body.querySelectorAll('[data-support-subtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextSub = (btn as HTMLElement).dataset.supportSubtab as 'report' | 'pr';
        if (nextSub) {
          supportSubtab = nextSub;
          proposalPreviewCache = null;
          renderSettingsDrawer();
        }
      });
    });

    body.querySelectorAll('[data-report-kind]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = (btn as HTMLElement).dataset.reportKind as 'feature' | 'bug' | 'discussion';
        if (k) {
          reportKindDraft = k;
          proposalPreviewCache = null;
          renderSettingsDrawer();
        }
      });
    });

    const evolveInp = document.getElementById('evolve-prompt-input') as HTMLTextAreaElement | null;
    evolveInp?.addEventListener('input', () => {
      evolvePromptDraft = evolveInp.value;
    });

    const effectiveIssueKind: 'feature' | 'bug' =
      reportKindDraft === 'bug' ? 'bug' : 'feature';

    const buildDiagnosticDigest = () => {
      const entries = snapshot?.diagnostics?.entries?.slice(0, 4) || [];
      if (entries.length === 0) return '(No recent diagnostic errors logged)';
      return entries
        .map((d) => `- [${d.category} · ${d.fingerprint} · ${d.occurrences}x] ${d.message}`)
        .join('\n');
    };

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

    document.getElementById('btn-evolve-local')?.addEventListener('click', async () => {
      const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
      if (!idea) {
        showToast('Describe the fix or capability you want first.');
        return;
      }
      const prompt = [
        `Please help evolve or fix PipeGravity locally based on my request below, following \`references/self-heal-and-upstream.md\`:`,
        `- **Request**: ${idea}`,
        `- **Installed Plugin Root**: \`${snapshot?.pluginRoot || '~/.gemini/config/plugins/pipegravity'}\``,
        `- **Active Project Workspace**: \`${snapshot?.workspace || ''}\``,
        `- **Recent Sanitized Diagnostics**:\n${buildDiagnosticDigest()}`,
        '',
        `**Mandatory Guardrails**: Keep any PipeGravity source enhancement **100% stack/project-agnostic and purely additive** (put project-only settings in \`.pipegravity.json\` via \`configure_pipegravity\`). Run \`npm run verify\` and refresh \`pipegravity_pipegravity\`.`,
      ].join('\n');
      await sendPromptToAgent(prompt, 'Started quiet background local test build.', {
        background: true,
      });
    });

    document.getElementById('btn-evolve-source-pr')?.addEventListener('click', async () => {
      const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
      if (!idea) {
        showToast('Describe the fix or enhancement you want to submit as a Draft PR first.');
        return;
      }
      const prompt = [
        `Please implement and submit an **agnostic, additive Draft Pull Request** to \`${repoUrl}\` for human review & release, following \`references/self-heal-and-upstream.md\`:`,
        `- **Proposal**: ${idea}`,
        `- **Recommended Upstream Source Checkout**: \`${snapshot?.upstreamContribDir || '~/.gemini/config/pipegravity-upstream-src'}\` (or current workspace if already \`pipegravity\`)`,
        `- **Recent Sanitized Diagnostics**:\n${buildDiagnosticDigest()}`,
        '',
        `Steps:`,
        `1. Fork/sync \`rbaccaro/pipegravity\` and create a clean \`feat/...\` or \`fix/...\` branch.`,
        `2. Generalize the solution so it is **100% project/stack-agnostic, zero-runtime-dependency (\`node:*\` only), \`AGPL-3.0-only\`, and purely additive**.`,
        `3. Add unit tests, run \`npm run verify\` (ensuring \`ui/app.html\` is rebuilt cleanly), update local plugin via \`scripts/install.sh --archive dist/pipegravity.zip\`, and open a **Draft Pull Request** (\`gh pr create --draft --repo rbaccaro/pipegravity\`) for maintainer review & release.`,
      ].join('\n');
      await sendPromptToAgent(
        prompt,
        'Dispatched background agent to build, verify & open a Draft PR on GitHub.',
        { background: true },
      );
    });

    document.getElementById('btn-preview-proposal')?.addEventListener('click', async () => {
      const idea = (evolveInp?.value || evolvePromptDraft || '').trim();
      if (!idea) {
        showToast('Describe your feature idea or bug report first.');
        return;
      }
      const firstLine = idea.split(/\r?\n/)[0].slice(0, 90);
      const res = await callAppTool('app_preview_upstream_proposal', {
        kind: effectiveIssueKind,
        title: `${effectiveIssueKind === 'bug' ? '[Bug]: ' : '[Feature]: '}${firstLine}`,
        description: idea,
        includeDiagnostics: effectiveIssueKind === 'bug',
      });
      const data = res.structuredContent as
        | { proposalPreview?: { title: string; body: string } }
        | undefined;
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
        showToast('Cleared local diagnostic log.');
      }
    });
    return;
  }

  // Default: `Settings` (`config`) tab with clean subtabs (zero stacked accordions!)
  const draft = ensureSettingsDraft()!;
  body.innerHTML = `
    <div class="pg-subtabs" role="tablist" aria-label="Configuration subtabs">
      <button class="pg-subtab-btn ${configSubtab === 'general' ? 'active' : ''}" data-cfg-subtab="general" type="button">General</button>
      <button class="pg-subtab-btn ${configSubtab === 'checks' ? 'active' : ''}" data-cfg-subtab="checks" type="button">Checks</button>
      <button class="pg-subtab-btn ${configSubtab === 'cloud' ? 'active' : ''}" data-cfg-subtab="cloud" type="button">Cloud</button>
      <button class="pg-subtab-btn ${configSubtab === 'env' ? 'active' : ''}" data-cfg-subtab="env" type="button">
        Env ${!ed.healthy ? '<span class="pg-dot warn"></span>' : ''}
      </button>
    </div>

    ${
      configSubtab === 'general'
        ? `
      <div class="pg-subcard">
        <div class="pg-field-grid">
          <label class="pg-field-label">Project Folder Path
            <input id="set-workspace" class="pg-input mono" type="text" value="${escapeHtml(draft.workspace)}" />
          </label>
          <label class="pg-field-label">Project Name
            <input id="set-project" class="pg-input" type="text" value="${escapeHtml(draft.projectName)}" />
          </label>
          <label class="pg-field-label">Preview Command (or __pipegravity_static__)
            <input id="set-dev-cmd" class="pg-input mono" type="text" value="${escapeHtml(draft.devCommand)}" />
          </label>
          <label class="pg-field-label">Preview Port
            <input id="set-dev-port" class="pg-input mono" type="number" value="${draft.devPort}" />
          </label>
          <label class="pg-field-label">Default Git Branch
            <input id="set-base-branch" class="pg-input mono" type="text" value="${escapeHtml(draft.baseBranch)}" />
          </label>
        </div>
      </div>

      <div class="pg-subcard">
        <div class="pg-switch-row">
          <div>
            <strong style="font-size:12.5px;">Quiet Background Auto-Heal</strong>
            <div class="pg-subtitle">Fix new unique preview or check errors quietly in a background thread without interrupting chat.</div>
          </div>
          <input id="toggle-auto-heal" class="pg-toggle-input" type="checkbox" ${snapshot.autoHeal ? 'checked' : ''} aria-label="Quiet Background Auto-Heal" />
        </div>
      </div>
    `
        : configSubtab === 'checks'
          ? `
      <div class="pg-subcard">
        <div class="pg-subtitle">Customize your Lint, Build, and Playwright browser test commands (auto-detected by default):</div>
        <div class="pg-field-grid">
          <label class="pg-field-label">Quick Lint &amp; Typecheck
            <input id="set-g-fast" class="pg-input mono" type="text" placeholder="npm run lint" value="${escapeHtml(draft.fastCheck)}" />
          </label>
          <label class="pg-field-label">Full Verify &amp; Build
            <input id="set-g-verify" class="pg-input mono" type="text" placeholder="npm test && npm run build" value="${escapeHtml(draft.fullVerify)}" />
          </label>
          <label class="pg-field-label">Playwright Browser E2E (Local)
            <input id="set-g-e2e-local" class="pg-input mono" type="text" placeholder="npx playwright test" value="${escapeHtml(draft.e2eTest)}" />
          </label>
          <label class="pg-field-label">Staging / Preview Playwright E2E
            <input id="set-g-e2e" class="pg-input mono" type="text" placeholder="npx playwright test" value="${escapeHtml(draft.stageE2e)}" />
          </label>
        </div>
      </div>
    `
          : configSubtab === 'cloud'
            ? `
      <div class="pg-subcard">
        <div class="pg-field-grid">
          <label class="pg-field-label">Preview / Staging URL
            <input id="set-stage-url" class="pg-input mono" type="text" placeholder="https://preview.example.com" value="${escapeHtml(draft.stageUrl)}" />
          </label>
          <label class="pg-field-label">Live Production URL
            <input id="set-prod-url" class="pg-input mono" type="text" placeholder="https://example.com" value="${escapeHtml(draft.prodUrl)}" />
          </label>
          <label class="pg-field-label">Deploy Preview Command
            <input id="set-g-stage" class="pg-input mono" type="text" value="${escapeHtml(draft.deployStage)}" />
          </label>
          <label class="pg-field-label">Publish Production Command
            <input id="set-g-prod" class="pg-input mono" type="text" value="${escapeHtml(draft.deployProd)}" />
          </label>
          <label class="pg-field-label">Rollback Command (Optional)
            <input id="set-g-rollback" class="pg-input mono" type="text" value="${escapeHtml(draft.rollbackProd)}" />
          </label>
        </div>
      </div>
    `
            : `
      <div class="pg-subcard">
        <div class="pg-card-head">
          <strong style="font-size:12.5px;">Environment Keys (.env)</strong>
          <span class="pg-badge ${ed.healthy ? 'success' : 'warning'}">
            ${ed.hasExample ? `${ed.configuredCount}/${ed.requiredCount} Ready` : 'No .env.example'}
          </span>
        </div>
        <div class="pg-subtitle">
          Compares variable <strong>names only</strong> in <code>${escapeHtml(ed.exampleFile || '.env.example')}</code> vs <code>${escapeHtml(ed.envFilesFound.join(', ') || '(no .env yet)')}</code>. Secret values are never read or logged.
          ${ed.hasExample && ed.envFilesFound.length === 0 ? '<br/><em>Optional for static/preview mode — needed if your app uses a local database or API keys.</em>' : ''}
          ${
            (ed.optionalEmptyKeys?.length || 0) > 0
              ? `<br/><span>✓ <strong>${ed.setCount ?? 0}</strong> set · <strong>${ed.optionalEmptyKeys!.length}</strong> optional left blank (matching <code>${escapeHtml(ed.exampleFile || '.env.example')}</code>).</span>`
              : ''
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
              ? `<button id="btn-init-env" class="pg-btn primary" type="button">Create .env from ${escapeHtml(ed.exampleFile || '.env.example')}</button>
                 <button id="btn-refresh-env" class="pg-btn" type="button">Re-Scan</button>`
              : ed.hasExample && ed.missingKeys.length > 0
                ? `<button id="btn-init-env" class="pg-btn primary" type="button">Sync ${ed.missingKeys.length} Missing Key(s) to .env</button>
                   <button id="btn-refresh-env" class="pg-btn" type="button">Re-Scan</button>`
                : `<button id="btn-refresh-env" class="pg-btn primary" type="button">Re-Scan .env Keys</button>`
          }
          ${
            ed.primaryEnvFileUri
              ? `<button id="btn-open-env-file" class="pg-file-chip" type="button">Open .env ↗</button>`
              : ''
          }
          ${
            s.hasConfigFile && s.configFileUri
              ? `<button id="btn-open-config-file" class="pg-file-chip" type="button">.pipegravity.json ↗</button>`
              : ''
          }
        </div>
      </div>
    `
    }

    ${
      configSubtab !== 'env'
        ? `
      <div class="pg-actions-row">
        <button id="btn-save-settings" class="pg-btn primary" type="button">Save Settings</button>
        <button id="btn-export-config" class="pg-btn" type="button">Export .pipegravity.json</button>
        <button id="btn-reset-settings" class="pg-btn" ${!snapshot.hasLocalOverrides ? 'disabled' : ''} type="button">Reset</button>
      </div>
    `
        : ''
    }
  `;

  body.querySelectorAll('[data-cfg-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      captureCurrentConfigSubtabInputs();
      const nextSub = (btn as HTMLElement).dataset.cfgSubtab as
        | 'general'
        | 'checks'
        | 'cloud'
        | 'env';
      if (nextSub) {
        configSubtab = nextSub;
        renderSettingsDrawer();
      }
    });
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
    showToast(data?.envInitResult?.message || data?.envInitResult?.error || 'Created .env file.');
    if (data?.envInitResult?.envFileUri) {
      void openWorkspaceFile(data.envInitResult.envFileUri);
    }
  });

  document.getElementById('btn-open-env-file')?.addEventListener('click', () => {
    if (ed.primaryEnvFileUri) void openWorkspaceFile(ed.primaryEnvFileUri);
  });

  document.getElementById('btn-refresh-env')?.addEventListener('click', async () => {
    const res = await callAppTool('app_env_doctor');
    const data = res.structuredContent as { envDoctor?: PipeGravitySnapshot['envDoctor'] } | undefined;
    if (data?.envDoctor && snapshot) {
      snapshot.envDoctor = data.envDoctor;
      renderTopBarAndPreviewState();
      renderSettingsDrawer();
      showToast('Re-scanned environment keys.');
    }
  });

  document.getElementById('btn-open-config-file')?.addEventListener('click', () => {
    if (s.configFileUri) void openWorkspaceFile(s.configFileUri);
  });

  const saveSettings = async (exportToRepo: boolean) => {
    captureCurrentConfigSubtabInputs();
    const d = ensureSettingsDraft()!;
    const workspaceChanged = Boolean(d.workspace && d.workspace !== snapshot?.workspace);
    const res = await callAppTool('app_save_settings', {
      ...(workspaceChanged ? { newWorkspacePath: d.workspace } : {}),
      projectName: workspaceChanged ? undefined : d.projectName,
      devCommand: workspaceChanged ? undefined : d.devCommand,
      devPort: workspaceChanged ? undefined : Number(d.devPort) || 5173,
      baseBranch: workspaceChanged ? undefined : d.baseBranch || 'main',
      stageUrl: workspaceChanged ? undefined : d.stageUrl,
      prodUrl: workspaceChanged ? undefined : d.prodUrl,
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
          ? `Switched project folder to ${snapshot?.stack.projectName || d.workspace}`
          : exportToRepo
            ? 'Saved & exported .pipegravity.json.'
            : 'Saved settings.',
      );
    }
  };

  document
    .getElementById('btn-save-settings')
    ?.addEventListener('click', () => void saveSettings(false));
  document
    .getElementById('btn-export-config')
    ?.addEventListener('click', () => void saveSettings(true));
  document.getElementById('btn-reset-settings')?.addEventListener('click', async () => {
    const res = await callAppTool('app_save_settings', { resetOverrides: true });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      ensureSettingsDraft(true);
      renderSettingsDrawer();
      showToast('Reset overrides to auto-detected defaults.');
    }
  });

  const autoHealToggle = document.getElementById('toggle-auto-heal') as HTMLInputElement | null;
  autoHealToggle?.addEventListener('change', async () => {
    const enabled = Boolean(autoHealToggle.checked);
    const res = await callAppTool('app_save_settings', { autoHeal: enabled });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    showToast(
      enabled
        ? 'Quiet Background Auto-Heal enabled.'
        : 'Quiet Background Auto-Heal turned off.',
    );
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

function applySnapshot(
  next: PipeGravitySnapshot,
  opts: { allowWorkspaceSwitch?: boolean } = {},
) {
  const nextEpoch = next.workspaceEpoch ?? 0;
  const epochAdvanced = snapshot !== null && nextEpoch > lastSeenWorkspaceEpoch;
  const currentlyUnbound =
    !pinnedWorkspace ||
    snapshot?.workspaceState === 'needs_project_folder' ||
    awaitingChatWorkspaceBind;

  // Only an UNBOUND pane (or a pane explicitly waiting on "Detect Folder from Chat") adopts a newly
  // configured workspace from background epoch bumps. Bound windows stay strictly isolated.
  if (
    !opts.allowWorkspaceSwitch &&
    currentlyUnbound &&
    epochAdvanced &&
    next.activeWorkspace &&
    !epochSwitchInFlight
  ) {
    lastSeenWorkspaceEpoch = nextEpoch;
    epochSwitchInFlight = true;
    void app
      .callServerTool({
        name: 'app_get_status',
        arguments: { workspacePath: next.activeWorkspace, passive: false },
      })
      .then((res) => {
        if (res.structuredContent) {
          manualFolderOverlayMode = null;
          folderBrowserTarget = null;
          awaitingChatWorkspaceBind = false;
          applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot, {
            allowWorkspaceSwitch: true,
          });
        }
      })
      .finally(() => {
        epochSwitchInFlight = false;
      });
    return;
  }

  if (nextEpoch > lastSeenWorkspaceEpoch) {
    lastSeenWorkspaceEpoch = nextEpoch;
  }

  if (opts.allowWorkspaceSwitch && next.workspace) {
    manualFolderOverlayMode = null;
    folderBrowserTarget = null;
    awaitingChatWorkspaceBind = false;
  }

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

  if (prevRunStatus === 'running' && next.currentRun?.status === 'passed') {
    // Auto-collapse console when a run passes cleanly so the UI stays calm!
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
  renderShipFlow();
  if (projectPopoverOpen) renderProjectPopover();
  if (activeDrawer === 'history') renderHistoryDrawer();
  if (activeDrawer === 'settings') renderSettingsDrawer();

  if (
    (!wasRunning && next.preview.running) ||
    (next.preview.running && prevDevPort !== next.preview.devPort)
  ) {
    const iframe = $('preview-iframe') as HTMLIFrameElement;
    iframe.src = `${next.preview.bridgeUrl}${currentRoute}`;
  }

  ensurePollingMode();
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

  pollTimer = window.setInterval(async () => {
    try {
      const res = await callAppTool('app_get_status', { passive: true });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
    } catch {
      // ignore
    }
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
  $('hdr-chevron').innerHTML = ICONS.chevronDown;
  $('btn-open-history').innerHTML = ICONS.history;
  $('settings-icon-slot').innerHTML = ICONS.settings;
  $('btn-nav-reload').innerHTML = ICONS.reload;
  $('icon-restart-slot').innerHTML = ICONS.reload;

  document.querySelector('[data-device="desktop"]')!.innerHTML = ICONS.desktop;
  document.querySelector('[data-device="tablet"]')!.innerHTML = ICONS.tablet;
  document.querySelector('[data-device="mobile"]')!.innerHTML = ICONS.mobile;
  $('btn-rotate').innerHTML = ICONS.rotate;
  $('icon-select-slot').innerHTML = ICONS.select;
  $('btn-preview-theme').innerHTML = ICONS.moonSun;
  $('btn-popout').innerHTML = ICONS.external;
  $('btn-close-history').innerHTML = ICONS.close;
  $('btn-close-settings').innerHTML = ICONS.close;
}

function setupDomListeners() {
  mountStaticIcons();

  // Topbar Preview button
  $('tab-btn-preview').addEventListener('click', () => {
    openDrawer(null);
    setMode('preview');
  });

  // Topbar Project/Branch Popover
  $('btn-project-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    projectPopoverOpen = !projectPopoverOpen;
    renderProjectPopover();
  });

  document.addEventListener('click', (e) => {
    if (!projectPopoverOpen) return;
    const pop = $('project-popover');
    const trigger = $('btn-project-menu');
    const target = e.target as Node;
    if (!pop.contains(target) && !trigger.contains(target)) {
      projectPopoverOpen = false;
      renderProjectPopover();
    }
  });

  // Drawers & Publish CTA
  $('btn-open-history').addEventListener('click', () =>
    openDrawer(activeDrawer === 'history' ? null : 'history'),
  );
  $('btn-open-settings').addEventListener('click', () =>
    openDrawer(activeDrawer === 'settings' ? null : 'settings'),
  );
  $('btn-close-history').addEventListener('click', () => openDrawer(null));
  $('btn-close-settings').addEventListener('click', () => openDrawer(null));
  $('drawer-backdrop').addEventListener('click', () => openDrawer(null));

  document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = (btn as HTMLElement).dataset.settingsTab as 'config' | 'support' | 'about';
      if (t) setSettingsTab(t);
    });
  });

  document.getElementById('btn-dismiss-width-tip')?.addEventListener('click', () => {
    widthTipDismissed = true;
    updateWidthTipBanner();
  });

  $('btn-publish-cta').addEventListener('click', () => {
    const wasViewingPublish = activeMode === 'publish' && activeDrawer === null;
    openDrawer(null);
    setMode(wasViewingPublish ? 'preview' : 'publish');
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (activeDrawer) openDrawer(null);
      if (projectPopoverOpen) {
        projectPopoverOpen = false;
        renderProjectPopover();
      }
      if (manualFolderOverlayMode !== null) {
        manualFolderOverlayMode = null;
        folderBrowserTarget = null;
        renderUnboundProjectOverlay();
      }
    }
  });

  // Preview Subbar Controls
  $('btn-toggle-server').addEventListener('click', () => void startOrTogglePreview());
  $('btn-restart-server').addEventListener('click', () => void startOrTogglePreview('restart'));

  $('btn-nav-reload').addEventListener('click', () => {
    if (snapshot?.preview.bridgeUrl) {
      const iframe = $('preview-iframe') as HTMLIFrameElement;
      iframe.src = `${snapshot.preview.bridgeUrl}${currentRoute}`;
    } else {
      postToPreviewBridge({ cmd: 'navigate', action: 'reload' });
    }
  });

  $('route-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = (($('route-input') as HTMLInputElement).value || '/').trim();
    currentRoute = raw.startsWith('/') ? raw : `/${raw}`;
    ($('route-input') as HTMLInputElement).value = currentRoute;
    if (snapshot?.preview.bridgeUrl) {
      const iframe = $('preview-iframe') as HTMLIFrameElement;
      iframe.src = `${snapshot.preview.bridgeUrl}${currentRoute}`;
    }
  });

  document.querySelectorAll('[data-device]').forEach((btn) => {
    btn.addEventListener('click', () => {
      deviceMode = (btn as HTMLElement).dataset.device as 'desktop' | 'tablet' | 'mobile';
      if (deviceMode === 'desktop') landscape = false;
      updateViewportLayout();
    });
  });

  $('btn-rotate').addEventListener('click', () => {
    landscape = !landscape;
    updateViewportLayout();
  });

  const ro = new ResizeObserver(() => {
    if (activeMode === 'preview') updateViewportLayout();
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
  });

  $('btn-preview-theme').addEventListener('click', () => {
    previewDarkTheme = !previewDarkTheme;
    postToPreviewBridge({
      cmd: 'set-theme',
      theme: previewDarkTheme ? 'dark' : 'light',
    });
    showToast(`Preview set to ${previewDarkTheme ? 'Dark' : 'Light'} mode.`);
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
        ? `Selected for next message: ${label}`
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

        await app.updateModelContext({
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
        showToast(`Attached ${label} to your next chat message.`);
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
  window.addEventListener('error', (ev) => {
    logSilentDiagnostic(
      'ui_error',
      ev.message || 'UI uncaught error',
      ev.error instanceof Error ? ev.error.stack || '' : '',
    );
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    logSilentDiagnostic(
      'ui_error',
      r instanceof Error ? r.message : String(r || 'UI unhandled rejection'),
      r instanceof Error ? r.stack || '' : '',
    );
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

  await app.connect();
  syncHostTheme(app.getHostContext());

  // Allow brief tick for host `ontoolinput` / `ontoolresult` delivery so this window locks
  // onto its exact conversation workspace before firing any unpinned fallback status poll.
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
