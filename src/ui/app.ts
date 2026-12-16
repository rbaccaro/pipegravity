// SPDX-License-Identifier: AGPL-3.0-only
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type {
  CapturedRuntimeError,
  CheckpointCommit,
  PipeGravitySnapshot,
  SelectedElementPayload,
  StepRecord,
} from './types';

const app = new App({ name: 'PipeGravity', version: '0.1.0' }, {});

const AuxPaneResponseSchema = z
  .object({
    isError: z.boolean().optional(),
  })
  .passthrough();

let snapshot: PipeGravitySnapshot | null = null;
let checkpoints: CheckpointCommit[] = [];
let activeTab: 'preview' | 'pipeline' | 'tools' = 'preview';
let activeSubTab: 'checkpoints' | 'env' | 'settings' = 'checkpoints';

// Preview state (persisted across tab switches)
let loadedBridgeOrigin = '';
let currentRoute = '/';
let deviceMode: 'desktop' | 'tablet' | 'mobile' = 'desktop';
let landscape = false;
let inspectMode = false;
let previewDarkTheme = true;
let selectedElement: SelectedElementPayload | null = null;
let capturedErrors: CapturedRuntimeError[] = [];
let errorDrawerOpen = false;

// Pipeline & checkpoint confirmation state
let pendingProdAction: 'deploy_prod' | 'rollback_prod' | null = null;
let pendingRestore: { hash: string; mode: 'restore' | 'revert' } | null = null;
let commitMessageDraft = '';
let showDraftPrForm = false;
let prBranchDraft = '';
let prTitleDraft = '';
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
  }, 3200);
}

function canSendMessage(): boolean {
  const caps = app.getHostCapabilities();
  return Boolean(caps?.message);
}

function canUpdateContext(): boolean {
  const caps = app.getHostCapabilities();
  return Boolean(caps?.updateModelContext);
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
    // Fall back to external openLink below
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
      showToast('Side-pane file view unavailable in full-page mode.');
    }
  } catch {
    showToast('Could not open file in side pane.');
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

function updateViewportLayout() {
  const stage = $('preview-stage');
  const frame = $('iframe-frame');
  const dimsBadge = $('viewport-dims');
  const rotateBtn = $('btn-rotate') as HTMLButtonElement;

  document.querySelectorAll('[data-device]').forEach((btn) => {
    const mode = (btn as HTMLElement).dataset.device;
    btn.classList.toggle('active-toggle', mode === deviceMode);
  });

  if (deviceMode === 'desktop') {
    rotateBtn.disabled = true;
    dimsBadge.style.display = 'none';
    frame.classList.remove('framed');
    frame.style.width = '100%';
    frame.style.height = '100%';
    frame.style.transform = 'none';
    return;
  }

  rotateBtn.disabled = false;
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
  dimsBadge.textContent = `${targetW}×${targetH} (${Math.round(scale * 100)}%)`;
}

function setActiveTab(tab: 'preview' | 'pipeline' | 'tools') {
  activeTab = tab;
  (['preview', 'pipeline', 'tools'] as const).forEach((t) => {
    const btn = $(`tab-btn-${t}`);
    const panel = $(`panel-${t}`);
    const isActive = t === tab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
    panel.classList.toggle('active', isActive);
  });

  if (tab === 'preview') {
    window.requestAnimationFrame(updateViewportLayout);
  } else if (tab === 'tools' && activeSubTab === 'checkpoints') {
    void refreshCheckpoints();
  }
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 0) return '';
  return `${(ms / 1000).toFixed(1)}s`;
}

function renderStepBadge(rec?: StepRecord): string {
  if (!rec) return `<span class="pg-badge">Not run</span>`;
  if (rec.status === 'running') return `<span class="pg-badge warning">Running…</span>`;
  if (rec.status === 'passed') {
    return `<span class="pg-badge success">✓ Passed ${formatDuration(rec.durationMs)}</span>`;
  }
  if (rec.status === 'cancelled') {
    return `<span class="pg-badge">Cancelled</span>`;
  }
  return `<span class="pg-badge danger">✗ Failed ${formatDuration(rec.durationMs)}</span>`;
}

function renderHeaderAndPreviewState() {
  if (!snapshot) return;
  $('hdr-project').textContent = snapshot.stack.projectName;
  $('hdr-stack').textContent = `${snapshot.stack.framework} · :${snapshot.preview.devPort}`;

  const gitParts = [snapshot.git.branch];
  if (snapshot.git.dirtyCount > 0) gitParts.push(`${snapshot.git.dirtyCount} dirty`);
  if (snapshot.git.aheadCount > 0) gitParts.push(`↑${snapshot.git.aheadCount}`);
  if (snapshot.git.behindCount > 0) gitParts.push(`↓${snapshot.git.behindCount}`);
  $('hdr-git').textContent = gitParts.join(' · ');

  const liveDot = $('preview-live-dot');
  liveDot.classList.toggle('live', snapshot.preview.running);

  const srvBtn = $('btn-toggle-server');
  if (snapshot.preview.running) {
    srvBtn.textContent = snapshot.preview.managedByPlugin ? 'Stop Preview' : 'Live (External)';
    srvBtn.classList.toggle('primary', false);
  } else {
    srvBtn.textContent = 'Start Preview';
    srvBtn.classList.toggle('primary', true);
  }

  // Load iframe once or when bridge origin changes — never reload on normal status polls!
  const iframe = $('preview-iframe') as HTMLIFrameElement;
  if (snapshot.preview.bridgeUrl && loadedBridgeOrigin !== snapshot.preview.bridgeUrl) {
    loadedBridgeOrigin = snapshot.preview.bridgeUrl;
    iframe.src = `${snapshot.preview.bridgeUrl}${currentRoute}`;
  }

  const runPill = $('tab-run-pill');
  runPill.style.display =
    snapshot.currentRun?.status === 'running' ? 'inline-flex' : 'none';

  const envDot = $('env-warn-dot');
  if (!snapshot.envDoctor.healthy) {
    envDot.style.display = 'inline-block';
    envDot.classList.add('warn');
  } else {
    envDot.style.display = 'none';
  }
}

function renderErrorsUI() {
  const count = capturedErrors.length;
  $('err-count').textContent = String(count);
  const pill = $('tab-err-pill');
  pill.textContent = `🐛 ${count}`;
  pill.style.display = count > 0 ? 'inline-flex' : 'none';

  const btnErrors = $('btn-errors');
  btnErrors.classList.toggle('danger', count > 0);

  const drawer = $('error-drawer');
  drawer.classList.toggle('open', errorDrawerOpen);

  const list = $('error-list');
  if (count === 0) {
    list.innerHTML = `<div style="color:var(--pg-text-secondary);padding:8px 0;">Zero runtime or console errors captured on ${escapeHtml(currentRoute)}.</div>`;
    return;
  }

  const allowMsg = canSendMessage();
  list.innerHTML = capturedErrors
    .map(
      (err, idx) => `
      <div class="pg-error-card">
        <div class="pg-card-head">
          <div>
            <span class="pg-badge danger">${escapeHtml(err.kind)}</span>
            <span class="pg-badge">${escapeHtml(err.route)}</span>
          </div>
          ${
            allowMsg
              ? `<button class="pg-btn primary" data-fix-error="${idx}">✨ Fix with Agent</button>`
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
      const err = capturedErrors[idx];
      if (!err) return;
      const prompt = [
        `Please diagnose and fix this runtime error captured in PipeGravity Live Preview:`,
        `- **Workspace**: \`${snapshot?.workspace || ''}\``,
        `- **Route**: \`${err.route}\``,
        `- **Type**: \`${err.kind}\``,
        `- **Message**: ${err.message}`,
        err.stack ? `\n\`\`\`text\n${err.stack}\n\`\`\`` : '',
      ]
        .filter(Boolean)
        .join('\n');
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      });
      showToast('Sent error + stack trace to Antigravity agent.');
    });
  });
}

function renderPipelineTab() {
  if (!snapshot) return;
  const { gates, stageUrl, prodUrl } = snapshot.stack;
  const isRunning = snapshot.currentRun?.status === 'running';
  const container = $('pipeline-gates');

  const dirtyOrUnpushed = snapshot.git.dirtyCount > 0 || snapshot.git.aheadCount > 0;

  container.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:10px;">
      <!-- Gate 1 -->
      <div class="pg-card">
        <div class="pg-card-head">
          <span class="pg-card-title">1. Fast Check</span>
          ${renderStepBadge(snapshot.steps.fast_check)}
        </div>
        <div class="pg-cmd-preview">${escapeHtml(gates.fastCheck || '(not configured — edit in Settings)')}</div>
        <div class="pg-actions-row">
          <button class="pg-btn primary" data-run-step="fast_check" ${isRunning || !gates.fastCheck ? 'disabled' : ''}>▶ Run Fast Check</button>
        </div>
      </div>

      <!-- Gate 2 -->
      <div class="pg-card">
        <div class="pg-card-head">
          <span class="pg-card-title">2. Full Verify</span>
          ${renderStepBadge(snapshot.steps.full_verify)}
        </div>
        <div class="pg-cmd-preview">${escapeHtml(gates.fullVerify || '(not configured — edit in Settings)')}</div>
        <div class="pg-actions-row">
          <button class="pg-btn primary" data-run-step="full_verify" ${isRunning || !gates.fullVerify ? 'disabled' : ''}>▶ Run Full Verify</button>
        </div>
      </div>

      <!-- Gate 3 -->
      <div class="pg-card">
        <div class="pg-card-head">
          <span class="pg-card-title">3. Staging</span>
          <div class="pg-actions-row">
            ${renderStepBadge(snapshot.steps.deploy_stage)}
            ${snapshot.steps.stage_e2e ? renderStepBadge(snapshot.steps.stage_e2e) : ''}
          </div>
        </div>
        <div class="pg-cmd-preview">${escapeHtml(gates.deployStage || '(configure deployStage in Settings)')}</div>
        <div class="pg-actions-row">
          <button class="pg-btn primary" data-run-step="deploy_stage" ${isRunning || !gates.deployStage ? 'disabled' : ''}>🚀 Deploy Stage</button>
          ${
            gates.deployStageFast
              ? `<button class="pg-btn" data-run-step="deploy_stage_fast" ${isRunning ? 'disabled' : ''} title="Deploy with --skip-verify">⚡ Fast Stage</button>`
              : ''
          }
          ${
            gates.stageE2e
              ? `<button class="pg-btn" data-run-step="stage_e2e" ${isRunning ? 'disabled' : ''}>🧪 Stage E2E</button>`
              : ''
          }
          ${
            stageUrl
              ? `<button class="pg-btn" data-open-url="${escapeHtml(stageUrl)}">Stage ↗</button>`
              : ''
          }
        </div>
      </div>

      <!-- Gate 4 -->
      <div class="pg-card">
        <div class="pg-card-head">
          <span class="pg-card-title">4. GitHub Sync &amp; PRs</span>
          <div class="pg-actions-row">
            <span class="pg-badge">🛡 Secret Scanner Active</span>
            ${renderStepBadge(snapshot.steps.git_sync)}
          </div>
        </div>
        <div style="font-size:12px;color:var(--pg-text-secondary);">
          Branch <code>${escapeHtml(snapshot.git.branch)}</code> · ${snapshot.git.dirtyCount} uncommitted · ${snapshot.git.aheadCount} ahead
        </div>
        <div class="pg-actions-row">
          <input id="commit-msg-input" class="pg-input" style="flex:1;min-width:160px;" type="text" placeholder="Commit message (e.g. feat: responsive header)" value="${escapeHtml(commitMessageDraft)}" />
          <button id="btn-git-sync" class="pg-btn primary" ${isRunning ? 'disabled' : ''}>⬆ Sync &amp; Push</button>
          <button id="btn-toggle-pr" class="pg-btn" ${!snapshot.git.ghAuthenticated ? 'title="Sign in with gh auth login to enable Draft PRs"' : ''}>⎇ New Branch + Draft PR</button>
        </div>
        ${
          showDraftPrForm
            ? `
          <div class="pg-card" style="background:var(--pg-bg);">
            <div class="pg-field-grid">
              <label class="pg-field-label">New Branch Name
                <input id="pr-branch-input" class="pg-input mono" type="text" placeholder="feat/my-change" value="${escapeHtml(prBranchDraft)}" />
              </label>
              <label class="pg-field-label">Draft PR Title
                <input id="pr-title-input" class="pg-input" type="text" placeholder="feat: describe summary" value="${escapeHtml(prTitleDraft)}" />
              </label>
            </div>
            <div class="pg-actions-row">
              <button id="btn-create-pr" class="pg-btn primary" ${!snapshot.git.ghAuthenticated || isRunning ? 'disabled' : ''}>Create Draft PR via gh</button>
              ${
                !snapshot.git.ghAuthenticated
                  ? `<span style="font-size:11px;color:var(--pg-warning);">Run <code>gh auth login</code> in terminal to enable.</span>`
                  : ''
              }
            </div>
          </div>`
            : ''
        }
      </div>

      <!-- Gate 5 -->
      <div class="pg-card">
        <div class="pg-card-head">
          <span class="pg-card-title">5. Production</span>
          ${renderStepBadge(snapshot.steps.deploy_prod)}
        </div>
        ${
          dirtyOrUnpushed
            ? `<div class="pg-warn-banner">⚠ Uncommitted (${snapshot.git.dirtyCount}) or unpushed (${snapshot.git.aheadCount}) changes exist. Run Step 4 (GitHub Sync) before promoting to Production.</div>`
            : ''
        }
        <div class="pg-cmd-preview">${escapeHtml(gates.deployProd || '(configure deployProd in Settings)')}</div>
        ${
          pendingProdAction
            ? `
          <div class="pg-confirm-box">
            <span>Confirm live <strong>${pendingProdAction === 'deploy_prod' ? 'Production Deploy' : 'Production Rollback'}</strong>?</span>
            <div class="pg-actions-row">
              <button id="btn-confirm-prod" class="pg-btn danger">Confirm Live Production</button>
              <button id="btn-cancel-prod" class="pg-btn">Cancel</button>
            </div>
          </div>`
            : `
          <div class="pg-actions-row">
            <button id="btn-req-prod" class="pg-btn primary" ${isRunning || !gates.deployProd ? 'disabled' : ''}>🚀 Promote / Deploy Prod</button>
            ${
              gates.rollbackProd
                ? `<button id="btn-req-rollback" class="pg-btn danger" ${isRunning ? 'disabled' : ''}>⏪ Rollback Prod</button>`
                : ''
            }
            ${
              prodUrl
                ? `<button class="pg-btn" data-open-url="${escapeHtml(prodUrl)}">Prod ↗</button>`
                : ''
            }
          </div>`
        }
      </div>
    </div>
  `;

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

  const commitInput = document.getElementById('commit-msg-input') as HTMLInputElement | null;
  commitInput?.addEventListener('input', () => {
    commitMessageDraft = commitInput.value;
  });

  document.getElementById('btn-git-sync')?.addEventListener('click', () => {
    void triggerStep('git_sync', false, commitMessageDraft);
  });

  document.getElementById('btn-toggle-pr')?.addEventListener('click', () => {
    showDraftPrForm = !showDraftPrForm;
    renderPipelineTab();
  });

  const prBranchInput = document.getElementById('pr-branch-input') as HTMLInputElement | null;
  prBranchInput?.addEventListener('input', () => {
    prBranchDraft = prBranchInput.value;
  });
  const prTitleInput = document.getElementById('pr-title-input') as HTMLInputElement | null;
  prTitleInput?.addEventListener('input', () => {
    prTitleDraft = prTitleInput.value;
  });

  document.getElementById('btn-create-pr')?.addEventListener('click', async () => {
    const res = await app.callServerTool({
      name: 'app_create_draft_pr',
      arguments: {
        branchName: prBranchDraft,
        commitMessage: commitMessageDraft || prTitleDraft,
        prTitle: prTitleDraft || commitMessageDraft,
      },
    });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
    const prRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)
      ?.draftPrResult;
    if (prRes?.ok && prRes.prUrl) {
      showToast(`Created Draft PR: ${prRes.prUrl}`);
      void openUrlOrPane(prRes.prUrl);
    } else if (prRes?.error) {
      showToast(prRes.error);
    }
  });

  document.getElementById('btn-req-prod')?.addEventListener('click', () => {
    pendingProdAction = 'deploy_prod';
    renderPipelineTab();
  });
  document.getElementById('btn-req-rollback')?.addEventListener('click', () => {
    pendingProdAction = 'rollback_prod';
    renderPipelineTab();
  });
  document.getElementById('btn-cancel-prod')?.addEventListener('click', () => {
    pendingProdAction = null;
    renderPipelineTab();
  });
  document.getElementById('btn-confirm-prod')?.addEventListener('click', () => {
    const act = pendingProdAction;
    pendingProdAction = null;
    if (act) void triggerStep(act, true);
  });

  renderStreamingConsole();
}

function renderStreamingConsole() {
  if (!snapshot) return;
  const run = snapshot.currentRun;
  const title = $('console-title');
  const timer = $('console-timer');
  const stopBtn = $('btn-stop-run');
  const sendFailBtn = $('btn-send-failure');
  const pre = $('console-pre');

  if (!run) {
    title.textContent = 'Pipeline Output · Idle';
    timer.textContent = '0.0s';
    stopBtn.style.display = 'none';
    sendFailBtn.style.display = 'none';
    return;
  }

  title.textContent = `${run.label} · ${run.status.toUpperCase()}`;
  const endTs = run.finishedAt || Date.now();
  timer.textContent = `${((endTs - run.startedAt) / 1000).toFixed(1)}s`;
  stopBtn.style.display = run.status === 'running' ? 'inline-flex' : 'none';
  sendFailBtn.style.display =
    run.status === 'failed' && canSendMessage() ? 'inline-flex' : 'none';

  pre.textContent = run.logTail || '';
  pre.scrollTop = pre.scrollHeight;
}

async function triggerStep(step: string, confirmProd: boolean, commitMessage?: string) {
  const res = await app.callServerTool({
    name: 'app_run_step',
    arguments: {
      step,
      confirmProd,
      commitMessage,
    },
  });
  if (res.structuredContent) {
    applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
  }
  ensurePollingMode();
}

async function refreshCheckpoints() {
  const res = await app.callServerTool({
    name: 'app_list_checkpoints',
    arguments: { limit: 15 },
  });
  const data = res.structuredContent as
    | { checkpoints?: CheckpointCommit[] }
    | undefined;
  if (data?.checkpoints) {
    checkpoints = data.checkpoints;
    renderToolsTab();
  }
}

function renderToolsTab() {
  if (!snapshot) return;
  document.querySelectorAll('[data-subtab]').forEach((btn) => {
    const st = (btn as HTMLElement).dataset.subtab;
    btn.classList.toggle('active-toggle', st === activeSubTab);
  });

  const cpEl = $('subpanel-checkpoints');
  const envEl = $('subpanel-env');
  const setEl = $('subpanel-settings');

  cpEl.style.display = activeSubTab === 'checkpoints' ? 'block' : 'none';
  envEl.style.display = activeSubTab === 'env' ? 'block' : 'none';
  setEl.style.display = activeSubTab === 'settings' ? 'block' : 'none';

  if (activeSubTab === 'checkpoints') {
    cpEl.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <div class="pg-card">
          <div class="pg-card-title">Save Quick Checkpoint</div>
          <div class="pg-actions-row">
            <input id="cp-msg-input" class="pg-input" style="flex:1;" type="text" placeholder="Describe checkpoint before risky refactor..." />
            <button id="btn-save-cp" class="pg-btn primary">💾 Save Checkpoint</button>
          </div>
          ${
            snapshot.git.changedFiles.length > 0
              ? `<div>
                  <div style="font-size:11.5px;color:var(--pg-text-secondary);margin-bottom:4px;">Uncommitted files (${snapshot.git.dirtyCount}) — click to open in Antigravity:</div>
                  <div class="pg-actions-row">
                    ${snapshot.git.changedFiles
                      .slice(0, 12)
                      .map(
                        (f) =>
                          `<button class="pg-file-chip" data-file-uri="${escapeHtml(f.fileUri)}">${escapeHtml(f.status)} ${escapeHtml(f.file)}</button>`,
                      )
                      .join('')}
                  </div>
                </div>`
              : `<div style="font-size:12px;color:var(--pg-text-secondary);">Working tree is clean.</div>`
          }
        </div>

        ${checkpoints
          .map(
            (cp) => `
          <div class="pg-card">
            <div class="pg-card-head">
              <div>
                <span class="pg-badge mono">${escapeHtml(cp.shortHash)}</span>
                <strong style="margin-left:4px;">${escapeHtml(cp.subject)}</strong>
              </div>
              <span style="font-size:11px;color:var(--pg-text-secondary);">${escapeHtml(cp.author)} · ${escapeHtml(cp.relativeTime)}</span>
            </div>
            ${
              cp.fileItems.length > 0
                ? `<div class="pg-actions-row">
                    ${cp.fileItems
                      .slice(0, 8)
                      .map(
                        (fi) =>
                          `<button class="pg-file-chip" data-file-uri="${escapeHtml(fi.fileUri)}">${escapeHtml(fi.file)}</button>`,
                      )
                      .join('')}
                    ${cp.changedFilesCount > 8 ? `<span class="pg-badge">+${cp.changedFilesCount - 8} more</span>` : ''}
                  </div>`
                : ''
            }
            ${
              pendingRestore && pendingRestore.hash === cp.hash
                ? `<div class="pg-confirm-box">
                    <span>Confirm <strong>${pendingRestore.mode === 'restore' ? 'Restore Snapshot' : 'Revert Commit'}</strong> (${escapeHtml(cp.shortHash)})?</span>
                    <div class="pg-actions-row">
                      <button class="pg-btn danger" data-confirm-restore="${escapeHtml(cp.hash)}" data-mode="${pendingRestore.mode}">Confirm</button>
                      <button class="pg-btn" id="btn-cancel-restore">Cancel</button>
                    </div>
                  </div>`
                : `<div class="pg-actions-row">
                    <button class="pg-btn" data-req-restore="${escapeHtml(cp.hash)}" data-mode="restore">⏪ Restore Snapshot</button>
                    <button class="pg-btn" data-req-restore="${escapeHtml(cp.hash)}" data-mode="revert">↩ Revert Commit</button>
                  </div>`
            }
          </div>
        `,
          )
          .join('')}
      </div>
    `;

    document.getElementById('btn-save-cp')?.addEventListener('click', async () => {
      const inp = document.getElementById('cp-msg-input') as HTMLInputElement | null;
      const res = await app.callServerTool({
        name: 'app_save_checkpoint',
        arguments: { message: inp?.value || '' },
      });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
      const cpRes = (res.structuredContent as unknown as PipeGravitySnapshot | undefined)
        ?.checkpointResult;
      showToast(cpRes?.ok ? `Saved checkpoint ${cpRes.shortHash}` : cpRes?.error || 'Failed');
      await refreshCheckpoints();
    });

    cpEl.querySelectorAll('[data-file-uri]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const uri = (btn as HTMLElement).dataset.fileUri || '';
        void openWorkspaceFile(uri);
      });
    });

    cpEl.querySelectorAll('[data-req-restore]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const hash = (btn as HTMLElement).dataset.reqRestore || '';
        const mode = ((btn as HTMLElement).dataset.mode || 'restore') as 'restore' | 'revert';
        pendingRestore = { hash, mode };
        renderToolsTab();
      });
    });

    document.getElementById('btn-cancel-restore')?.addEventListener('click', () => {
      pendingRestore = null;
      renderToolsTab();
    });

    cpEl.querySelectorAll('[data-confirm-restore]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const hash = (btn as HTMLElement).dataset.confirmRestore || '';
        const mode = ((btn as HTMLElement).dataset.mode || 'restore') as 'restore' | 'revert';
        pendingRestore = null;
        const res = await app.callServerTool({
          name: 'app_restore_checkpoint',
          arguments: { commitHash: hash, mode, confirmed: true },
        });
        if (res.structuredContent) {
          applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        }
        showToast(res.isError ? 'Checkpoint restore failed.' : 'Restored checkpoint cleanly.');
        await refreshCheckpoints();
      });
    });
  } else if (activeSubTab === 'env') {
    const ed = snapshot.envDoctor;
    envEl.innerHTML = `
      <div class="pg-card">
        <div class="pg-card-head">
          <span class="pg-card-title">🔐 Zero-Knowledge Env Doctor</span>
          <span class="pg-badge ${ed.healthy ? 'success' : 'warning'}">
            ${ed.hasExample ? `${ed.configuredCount}/${ed.requiredCount} Configured` : 'No .env.example'}
          </span>
        </div>
        <div style="font-size:12px;color:var(--pg-text-secondary);">
          Compares variable <strong>names only</strong> between <code>${escapeHtml(ed.exampleFile || '.env.example')}</code> and local <code>${escapeHtml(ed.envFilesFound.join(', ') || '(none found)')}</code>. Secret values are never read, logged, or sent to the model.
        </div>
        ${
          ed.missingKeys.length > 0
            ? `<div>
                <div style="font-weight:600;color:var(--pg-danger);margin-bottom:4px;">Missing Variables (${ed.missingKeys.length}):</div>
                <div class="pg-actions-row">
                  ${ed.missingKeys.map((k) => `<span class="pg-badge danger">${escapeHtml(k)}</span>`).join('')}
                </div>
              </div>`
            : ''
        }
        ${
          ed.emptyKeys.length > 0
            ? `<div>
                <div style="font-weight:600;color:var(--pg-warning);margin-bottom:4px;">Empty Variables (${ed.emptyKeys.length}):</div>
                <div class="pg-actions-row">
                  ${ed.emptyKeys.map((k) => `<span class="pg-badge warning">${escapeHtml(k)}</span>`).join('')}
                </div>
              </div>`
            : ''
        }
        ${
          ed.hasExample && ed.healthy
            ? `<div style="color:var(--pg-success);font-weight:600;">✓ Every variable in ${escapeHtml(ed.exampleFile || '.env.example')} is present and non-empty.</div>`
            : ''
        }
        <div class="pg-actions-row">
          <button id="btn-refresh-env" class="pg-btn">↻ Re-Scan Keys</button>
        </div>
      </div>
    `;
    document.getElementById('btn-refresh-env')?.addEventListener('click', async () => {
      const res = await app.callServerTool({ name: 'app_env_doctor', arguments: {} });
      const data = res.structuredContent as { envDoctor?: PipeGravitySnapshot['envDoctor'] } | undefined;
      if (data?.envDoctor && snapshot) {
        snapshot.envDoctor = data.envDoctor;
        renderHeaderAndPreviewState();
        renderToolsTab();
        showToast('Env Doctor refreshed.');
      }
    });
  } else if (activeSubTab === 'settings') {
    const s = snapshot.stack;
    setEl.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px;">
        <div class="pg-card">
          <div class="pg-card-title">Active Workspace Folder</div>
          ${
            snapshot.candidateWorkspaces.length > 1
              ? `<select id="ws-select" class="pg-input mono">
                  ${snapshot.candidateWorkspaces
                    .map(
                      (w) =>
                        `<option value="${escapeHtml(w)}" ${w === snapshot?.workspace ? 'selected' : ''}>${escapeHtml(w)}</option>`,
                    )
                    .join('')}
                </select>`
              : ''
          }
          <div class="pg-actions-row">
            <input id="ws-input" class="pg-input mono" style="flex:1;" type="text" value="${escapeHtml(snapshot.workspace)}" />
            <button id="btn-switch-ws" class="pg-btn primary">Switch Workspace</button>
          </div>
        </div>

        <div class="pg-card">
          <div class="pg-card-title">Stack, Preview &amp; Gate Commands</div>
          <div class="pg-field-grid">
            <label class="pg-field-label">Project Name
              <input id="set-project" class="pg-input" type="text" value="${escapeHtml(s.projectName)}" />
            </label>
            <label class="pg-field-label">Dev Server Command
              <input id="set-dev-cmd" class="pg-input mono" type="text" value="${escapeHtml(s.devCommand)}" />
            </label>
            <label class="pg-field-label">Dev Server Port
              <input id="set-dev-port" class="pg-input mono" type="number" value="${s.devPort}" />
            </label>
            <label class="pg-field-label">Stage URL
              <input id="set-stage-url" class="pg-input mono" type="text" placeholder="https://stage.example.com" value="${escapeHtml(s.stageUrl)}" />
            </label>
            <label class="pg-field-label">Production URL
              <input id="set-prod-url" class="pg-input mono" type="text" placeholder="https://example.com" value="${escapeHtml(s.prodUrl)}" />
            </label>
            <label class="pg-field-label">Step 1 — Fast Check Command
              <input id="set-g-fast" class="pg-input mono" type="text" value="${escapeHtml(s.gates.fastCheck)}" />
            </label>
            <label class="pg-field-label">Step 2 — Full Verify Command
              <input id="set-g-verify" class="pg-input mono" type="text" value="${escapeHtml(s.gates.fullVerify)}" />
            </label>
            <label class="pg-field-label">Step 3 — Deploy Stage Command
              <input id="set-g-stage" class="pg-input mono" type="text" value="${escapeHtml(s.gates.deployStage)}" />
            </label>
            <label class="pg-field-label">Step 3 — Stage E2E Command
              <input id="set-g-e2e" class="pg-input mono" type="text" value="${escapeHtml(s.gates.stageE2e)}" />
            </label>
            <label class="pg-field-label">Step 5 — Deploy / Promote Production Command
              <input id="set-g-prod" class="pg-input mono" type="text" value="${escapeHtml(s.gates.deployProd)}" />
            </label>
            <label class="pg-field-label">Step 5 — Rollback Production Command
              <input id="set-g-rollback" class="pg-input mono" type="text" value="${escapeHtml(s.gates.rollbackProd)}" />
            </label>
          </div>
          <div class="pg-actions-row">
            <button id="btn-save-settings" class="pg-btn primary">Save Settings</button>
            <button id="btn-export-config" class="pg-btn">Export .pipegravity.json</button>
          </div>
        </div>
      </div>
    `;

    const wsSel = document.getElementById('ws-select') as HTMLSelectElement | null;
    wsSel?.addEventListener('change', () => {
      const wsInp = document.getElementById('ws-input') as HTMLInputElement | null;
      if (wsInp) wsInp.value = wsSel.value;
    });

    document.getElementById('btn-switch-ws')?.addEventListener('click', async () => {
      const wsInp = document.getElementById('ws-input') as HTMLInputElement | null;
      if (!wsInp?.value.trim()) return;
      const res = await app.callServerTool({
        name: 'app_set_workspace',
        arguments: { workspacePath: wsInp.value.trim() },
      });
      if (res.structuredContent) {
        loadedBridgeOrigin = '';
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        postToPreviewBridge({ cmd: 'navigate', action: 'reload' });
        showToast('Switched active workspace.');
      } else {
        showToast('Workspace path not found.');
      }
    });

    const saveSettings = async (exportToRepo: boolean) => {
      const val = (id: string) =>
        ((document.getElementById(id) as HTMLInputElement | null)?.value || '').trim();
      const res = await app.callServerTool({
        name: 'app_save_settings',
        arguments: {
          projectName: val('set-project'),
          devCommand: val('set-dev-cmd'),
          devPort: Number(val('set-dev-port')) || 5173,
          stageUrl: val('set-stage-url'),
          prodUrl: val('set-prod-url'),
          gates: {
            fastCheck: val('set-g-fast'),
            fullVerify: val('set-g-verify'),
            deployStage: val('set-g-stage'),
            stageE2e: val('set-g-e2e'),
            deployProd: val('set-g-prod'),
            rollbackProd: val('set-g-rollback'),
          },
          exportToRepo,
        },
      });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
        showToast(
          exportToRepo ? 'Exported .pipegravity.json to workspace.' : 'Saved settings.',
        );
      }
    };

    document
      .getElementById('btn-save-settings')
      ?.addEventListener('click', () => void saveSettings(false));
    document
      .getElementById('btn-export-config')
      ?.addEventListener('click', () => void saveSettings(true));
  }
}

function applySnapshot(next: PipeGravitySnapshot) {
  const wasRunning = snapshot?.preview.running ?? false;
  snapshot = next;

  if (next.initialTab && ['preview', 'pipeline', 'tools'].includes(next.initialTab)) {
    setActiveTab(next.initialTab);
  }

  renderHeaderAndPreviewState();
  renderPipelineTab();
  if (activeTab === 'tools') {
    renderToolsTab();
  }

  // If dev server just came online, reload standby iframe automatically
  if (!wasRunning && next.preview.running) {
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
  const intervalMs = running ? 900 : 6000;

  pollTimer = window.setInterval(async () => {
    try {
      const res = await app.callServerTool({ name: 'app_get_status', arguments: {} });
      if (res.structuredContent) {
        applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
      }
    } catch {
      // ignore transient poll failures
    }
  }, intervalMs);

  if (running) {
    elapsedTimer = window.setInterval(() => {
      renderStreamingConsole();
    }, 200);
  }
}

function setupDomListeners() {
  // Primary tabs
  document.querySelectorAll('.pg-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = (btn as HTMLElement).dataset.tab as 'preview' | 'pipeline' | 'tools';
      if (t) setActiveTab(t);
    });
  });

  // Subtabs
  document.querySelectorAll('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSubTab = (btn as HTMLElement).dataset.subtab as
        | 'checkpoints'
        | 'env'
        | 'settings';
      if (activeSubTab === 'checkpoints') void refreshCheckpoints();
      renderToolsTab();
    });
  });

  // Start / Stop Preview
  $('btn-toggle-server').addEventListener('click', async () => {
    if (!snapshot) return;
    const action =
      snapshot.preview.running && snapshot.preview.managedByPlugin ? 'stop' : 'start';
    $('btn-toggle-server').textContent = action === 'start' ? 'Starting…' : 'Stopping…';
    const res = await app.callServerTool({
      name: 'app_toggle_preview',
      arguments: { action },
    });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
  });

  // Navigation
  $('btn-nav-back').addEventListener('click', () =>
    postToPreviewBridge({ cmd: 'navigate', action: 'back' }),
  );
  $('btn-nav-fwd').addEventListener('click', () =>
    postToPreviewBridge({ cmd: 'navigate', action: 'forward' }),
  );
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

  // Responsive Viewport Icons + Rotate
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
    if (activeTab === 'preview') updateViewportLayout();
  });
  ro.observe($('preview-stage'));

  // Inspect Element Picker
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

  // Error Drawer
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

  // Preview Theme Toggle
  $('btn-preview-theme').addEventListener('click', () => {
    previewDarkTheme = !previewDarkTheme;
    postToPreviewBridge({
      cmd: 'set-theme',
      theme: previewDarkTheme ? 'dark' : 'light',
    });
    showToast(`Preview theme set to ${previewDarkTheme ? 'Dark' : 'Light'}.`);
  });

  // Pop-out
  $('btn-popout').addEventListener('click', () => {
    if (snapshot?.preview.directUrl) {
      void openUrlOrPane(`${snapshot.preview.directUrl}${currentRoute}`);
    }
  });

  // Console Stop + Send Failure
  $('btn-stop-run').addEventListener('click', async () => {
    const res = await app.callServerTool({ name: 'app_cancel_run', arguments: {} });
    if (res.structuredContent) {
      applySnapshot(res.structuredContent as unknown as PipeGravitySnapshot);
    }
  });

  $('btn-send-failure').addEventListener('click', async () => {
    if (!snapshot?.currentRun || !canSendMessage()) return;
    const run = snapshot.currentRun;
    const prompt = [
      `Pipeline gate **${run.label}** (\`${run.command}\`) failed in \`${snapshot.workspace}\`. Please inspect the output below and fix the root cause:`,
      '',
      '```text',
      run.logTail.slice(-6000),
      '```',
    ].join('\n');
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    showToast('Sent pipeline failure log to Antigravity agent.');
  });

  // Messages from __pipegravity_bridge__ inside preview iframe
  window.addEventListener('message', async (ev) => {
    const data = ev.data;
    if (!data || data.source !== '__pipegravity_bridge__') return;

    if (data.type === 'route' && typeof data.route === 'string') {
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
        ? `🎯 Attached to next prompt: ${label} (${el.selector})`
        : `🎯 Selected: ${label} (${el.selector})`;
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
        showToast(`Attached ${label} as context pill on your next prompt.`);
      }
    } else if (data.type === 'runtime-error' && data.error) {
      const err = data.error as CapturedRuntimeError;
      capturedErrors = [err, ...capturedErrors].slice(0, 50);
      renderErrorsUI();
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
  setupDomListeners();

  // Register MCP App handlers BEFORE app.connect() so no notification is missed
  app.ontoolinput = ({ arguments: args }) => {
    const initialTab = args?.initialTab as 'preview' | 'pipeline' | 'tools' | undefined;
    if (initialTab && ['preview', 'pipeline', 'tools'].includes(initialTab)) {
      setActiveTab(initialTab);
    }
  };

  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      applySnapshot(result.structuredContent as unknown as PipeGravitySnapshot);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    syncHostTheme(ctx as ReturnType<typeof app.getHostContext>);
  };

  await app.connect();
  syncHostTheme(app.getHostContext());

  // When launched from aux_pane "+" menu or global sidebar, fetch initial status if needed
  if (!snapshot) {
    try {
      const res = await app.callServerTool({ name: 'app_get_status', arguments: {} });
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
