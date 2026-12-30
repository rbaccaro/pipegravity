// SPDX-License-Identifier: Apache-2.0

/**
 * Pure, browser-safe 2-state connection model and adaptive Publish resolver.
 * Zero Node built-ins, zero npm deps — shared identically between MCP server, UI, and tests.
 */

/**
 * Evaluates GitHub connection state for a single workspace.
 * Strictly binary: `'connected'` (read-only) or `'disconnected'`.
 * Never guesses or falls back to another workspace's account.
 *
 * @param {{ githubAccount?: string, remoteUrl?: string, baseBranch?: string, ghAuthenticated?: boolean }} input
 */
export function resolveGithubConnectionState({
  githubAccount = '',
  remoteUrl = '',
  baseBranch = 'main',
  ghAuthenticated = false,
} = {}) {
  const account = String(githubAccount || '').trim().replace(/^@/, '');
  const repo = String(remoteUrl || '').trim();
  const connected = Boolean(account || (repo && ghAuthenticated));
  if (!connected) {
    return {
      state: /** @type {'disconnected'} */ ('disconnected'),
      readOnly: false,
      account: '',
      repo: '',
      baseBranch: String(baseBranch || 'main').trim() || 'main',
    };
  }
  return {
    state: /** @type {'connected'} */ ('connected'),
    readOnly: true,
    account,
    repo,
    baseBranch: String(baseBranch || 'main').trim() || 'main',
  };
}

/**
 * Evaluates Google Cloud connection state for a single workspace.
 * Strictly binary: `'connected'` (read-only) or `'disconnected'`.
 *
 * @param {{ account?: string, projectId?: string, region?: string, stageService?: string, prodService?: string, stageWorkflow?: string, prodWorkflow?: string, skipServiceLink?: boolean }} input
 */
export function resolveCloudConnectionState({
  account = '',
  projectId = '',
  region = '',
  stageService = '',
  prodService = '',
  stageWorkflow = '',
  prodWorkflow = '',
  skipServiceLink = false,
} = {}) {
  const cleanAccount = String(account || '').trim();
  const cleanProject = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanStage = String(stageService || '').trim();
  const cleanProd = String(prodService || '').trim();
  const cleanStageWf = String(stageWorkflow || '').trim();
  const cleanProdWf = String(prodWorkflow || '').trim();
  // Item 4: Connected ONLY after the user links Staging, links Production, or presses Skip.
  // Merely choosing a project leaves the tab disconnected so the service picker stays visible.
  const hasLinkedResource = Boolean(cleanStage || cleanProd || cleanStageWf || cleanProdWf || skipServiceLink);
  const connected = Boolean(cleanProject && hasLinkedResource);
  if (!connected) {
    return {
      state: /** @type {'disconnected'} */ ('disconnected'),
      readOnly: false,
      account: cleanAccount,
      projectId: cleanProject,
      region: cleanRegion,
      stageService: cleanStage,
      prodService: cleanProd,
      stageWorkflow: cleanStageWf,
      prodWorkflow: cleanProdWf,
    };
  }
  return {
    state: /** @type {'connected'} */ ('connected'),
    readOnly: true,
    account: cleanAccount,
    projectId: cleanProject,
    region: cleanRegion,
    stageService: cleanStage,
    prodService: cleanProd,
    stageWorkflow: cleanStageWf,
    prodWorkflow: cleanProdWf,
  };
}

/**
 * Clears ONLY the active workspace's connection fields for the given provider.
 * Returns a pure patch object for workspace overrides — never touches global `gh` or `gcloud` config.
 *
 * @param {'github' | 'cloud'} provider
 */
export function buildWorkspaceDisconnectPatch(provider) {
  if (provider === 'github') {
    return {
      githubAccount: '',
      github: { account: '' },
    };
  }
  return {
    stageUrl: '',
    prodUrl: '',
    cloud: {
      gcpAccount: '',
      gcpProjectId: '',
      gcpRegion: '',
      stageService: '',
      prodService: '',
      linkedJobs: [],
      linkedDatabases: [],
      linkedHostingSites: [],
    },
    workflows: {
      stage: { file: '', ref: '' },
      prod: { file: '', ref: '' },
    },
  };
}

/**
 * Adaptive Publish state for all 4 optional provider combinations:
 * 1. No providers connected -> "Connect Provider"
 * 2. GitHub only -> "Send to GitHub (PR)"
 * 3. GitHub + Staging -> "Send to GitHub (PR)" -> "Deploy to Staging"
 * 4. GitHub + Staging + Production -> "Send to GitHub (PR)" -> "Deploy to Staging" -> "Promote to Production"
 *
 * @param {{ githubConnected?: boolean, hasStaging?: boolean, hasProduction?: boolean }} input
 */
export function resolveAdaptivePublishState({
  githubConnected = false,
  hasStaging = false,
  hasProduction = false,
} = {}) {
  if (!githubConnected) {
    return {
      mode: /** @type {'none'} */ ('none'),
      primaryLabel: 'Connect Provider',
      showGithubStep: false,
      showStagingStep: false,
      showProductionStep: false,
      showOptionalCloudLink: false,
    };
  }
  if (!hasStaging && !hasProduction) {
    return {
      mode: /** @type {'github_only'} */ ('github_only'),
      primaryLabel: 'Send to GitHub (PR)',
      showGithubStep: true,
      showStagingStep: false,
      showProductionStep: false,
      showOptionalCloudLink: true,
    };
  }
  if (hasStaging && !hasProduction) {
    return {
      mode: /** @type {'github_stage'} */ ('github_stage'),
      primaryLabel: 'Send to GitHub (PR)',
      showGithubStep: true,
      showStagingStep: true,
      showProductionStep: false,
      showOptionalCloudLink: false,
    };
  }
  return {
    mode: /** @type {'github_stage_prod'} */ ('github_stage_prod'),
    primaryLabel: 'Send to GitHub (PR)',
    showGithubStep: true,
    showStagingStep: hasStaging,
    showProductionStep: hasProduction,
    showOptionalCloudLink: false,
  };
}

/**
 * Pure behavioral helper that waits for a background step (e.g. `fast_check`)
 * to leave `'running'` state before returning its final status.
 *
 * @param {{
 *   poll: () => Promise<{ currentRun?: { step?: string, status?: string } | null, steps?: Record<string, { status?: string }> } | null>,
 *   step: string,
 *   timeoutMs?: number,
 *   intervalMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} opts
 * @returns {Promise<string>}
 */
export async function waitForStepStatus({
  poll,
  step,
  timeoutMs = 120000,
  intervalMs = 800,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const snap = await poll();
    const cur = snap?.currentRun;
    if (!cur || cur.step !== step || cur.status !== 'running') {
      const stepStatus = snap?.steps?.[step]?.status;
      return stepStatus || cur?.status || 'unknown';
    }
    await sleep(intervalMs);
  }
  return 'timeout';
}

/**
 * Pure fail-closed interpreter for `app_check_workflow_preflight` MCP responses.
 * Any tool error, missing payload, or `ok: false` blocks workflow dispatch.
 *
 * @param {{ isError?: boolean, structuredContent?: { ok?: boolean, error?: string, missingVars?: string[], missingSecrets?: string[], settingsUrl?: string } | null } | null | undefined} res
 */
export function evaluatePreflightOutcome(res) {
  const pre = res?.structuredContent;
  if (!res || res.isError || !pre || pre.ok !== true) {
    return {
      ok: false,
      error: pre?.error || 'Workflow preflight check failed.',
      missingVars: Array.isArray(pre?.missingVars) ? pre.missingVars : [],
      missingSecrets: Array.isArray(pre?.missingSecrets) ? pre.missingSecrets : [],
      settingsUrl: pre?.settingsUrl || '',
    };
  }
  return {
    ok: true,
    error: '',
    missingVars: [],
    missingSecrets: [],
    settingsUrl: pre.settingsUrl || '',
  };
}

/**
 * Pure resolver producing AT MOST ONE deploy row per target (stage, prod, rollback),
 * never mixing a locked workflow row with a duplicate local row.
 * Supports local-only workspaces without GitHub connected and `deployStageFast`.
 *
 * @param {{
 *   stageWf?: string,
 *   prodWf?: string,
 *   gates?: { fullVerify?: string, fastCheck?: string, e2eTest?: string, deployStage?: string, deployStageFast?: string, stageE2e?: string, deployProd?: string, rollbackProd?: string },
 *   steps?: Record<string, { status?: string } | undefined>,
 *   gateResult?: { stage?: { allowed: boolean, reason: string }, prod?: { allowed: boolean, reason: string } } | null,
 * }} input
 */
export function resolveDeployRows({
  stageWf = '',
  prodWf = '',
  gates = {},
  steps = {},
  gateResult = null,
} = {}) {
  const cleanStageWf = String(stageWf || '').trim();
  const cleanProdWf = String(prodWf || '').trim();
  const hasLocalStage = Boolean(gates.deployStage || gates.deployStageFast);
  const hasLocalProd = Boolean(gates.deployProd);
  const localStageStep = gates.deployStage ? 'deploy_stage' : 'deploy_stage_fast';

  const stageRow = cleanStageWf
    ? {
        target: /** @type {'stage'} */ ('stage'),
        mode: /** @type {'workflow'} */ ('workflow'),
        step: 'deploy_stage',
        workflowFile: cleanStageWf,
        allowed: Boolean(gateResult?.stage?.allowed),
        reason: gateResult?.stage?.reason || 'CI status not checked yet.',
      }
    : hasLocalStage
      ? {
          target: /** @type {'stage'} */ ('stage'),
          mode: /** @type {'local'} */ ('local'),
          step: localStageStep,
          workflowFile: '',
          allowed: true,
          reason: '',
        }
      : null;

  // Previous Production lock (minus githubGate): require configured checks/stage/stage_e2e to pass
  const checksStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
  let productionLockedReason = '';
  if (checksStep && steps[checksStep]?.status !== 'passed') {
    productionLockedReason = `Pass ${checksStep === 'full_verify' ? 'Verify & Build' : 'Fast Check'} first`;
  } else if (gates.e2eTest && steps.e2e_test?.status !== 'passed') {
    productionLockedReason = 'Pass Playwright E2E first';
  } else if (hasLocalStage && steps[localStageStep]?.status !== 'passed' && steps.deploy_stage?.status !== 'passed') {
    productionLockedReason = 'Pass Deploy to Staging first';
  } else if (gates.stageE2e && steps.stage_e2e?.status !== 'passed') {
    productionLockedReason = 'Pass Verify Staging (E2E) first';
  }

  const prodRow = cleanProdWf
    ? {
        target: /** @type {'prod'} */ ('prod'),
        mode: /** @type {'workflow'} */ ('workflow'),
        step: 'deploy_prod',
        workflowFile: cleanProdWf,
        allowed: Boolean(gateResult?.prod?.allowed),
        reason: gateResult?.prod?.reason || 'CI status not checked yet.',
      }
    : hasLocalProd
      ? {
          target: /** @type {'prod'} */ ('prod'),
          mode: /** @type {'local'} */ ('local'),
          step: 'deploy_prod',
          workflowFile: '',
          allowed: !productionLockedReason,
          reason: productionLockedReason,
        }
      : null;

  const rollbackRow = gates.rollbackProd
    ? {
        target: /** @type {'rollback'} */ ('rollback'),
        mode: /** @type {'local'} */ ('local'),
        step: 'rollback_prod',
        workflowFile: '',
        allowed: true,
        reason: '',
      }
    : null;

  return { stageRow, prodRow, rollbackRow };
}

/**
 * Returns true for automated bot-managed branch names that should not clutter local dropdowns.
 * @param {string} branch
 * @returns {boolean}
 */
export function isBotManagedBranch(branch) {
  const clean = String(branch || '').trim().replace(/^origin\//, '');
  if (!clean) return false;
  return /^(?:release-please--|dependabot\/|renovate\/)/i.test(clean);
}

/**
 * Groups local branches for the Branch dropdown into three distinct sections:
 * - `activeDefault`: current branch and `baseBranch`
 * - `openPr`: branches matching an open GitHub PR
 * - `localOnly`: remaining branches (no remote tracking branch / no open PR)
 * Filters out bot-managed branches unless literally checked out as `activeBranch`.
 * @param {{
 *   branches?: string[],
 *   activeBranch?: string,
 *   baseBranch?: string,
 *   openPrBranches?: string[],
 * }} [options]
 */
export function groupBranchesForDropdown({
  branches = [],
  activeBranch = '',
  baseBranch = 'main',
  openPrBranches = [],
} = {}) {
  const cur = String(activeBranch || '').trim();
  const base = String(baseBranch || 'main').trim() || 'main';
  const openSet = new Set(openPrBranches.map((b) => String(b || '').trim()).filter(Boolean));
  const seen = new Set();
  /** @type {string[]} */
  const activeDefault = [];
  /** @type {string[]} */
  const openPr = [];
  /** @type {string[]} */
  const localOnly = [];

  for (const raw of branches) {
    const name = String(raw || '').trim();
    if (!name || seen.has(name)) continue;
    if (isBotManagedBranch(name) && name !== cur) continue;
    seen.add(name);
    if (name === cur || name === base) {
      activeDefault.push(name);
    } else if (openSet.has(name)) {
      openPr.push(name);
    } else {
      localOnly.push(name);
    }
  }
  return { activeDefault, openPr, localOnly };
}

/**
 * Pure 2-step confirmation controller for Production workflow dispatch.
 * Guarantees:
 * - First click (`request`) only opens pending state, never dispatches.
 * - `confirm(currentSha)` succeeds ONCE; double-click is rejected.
 * - Changed SHA blocks and clears pending state immediately.
 */
export function createProdConfirmController() {
  /** @type {{ workflowFile: string, ref: string, remoteSha: string, workspace: string } | null} */
  let pending = null;
  let inFlight = false;

  return {
    /** @param {{ workflowFile: string, ref: string, remoteSha: string, workspace?: string }} payload */
    request(payload) {
      if (!payload || !payload.remoteSha) {
        pending = null;
        return;
      }
      pending = {
        workflowFile: String(payload.workflowFile || ''),
        ref: String(payload.ref || ''),
        remoteSha: String(payload.remoteSha || '').trim().toLowerCase(),
        workspace: String(payload.workspace || '').trim(),
      };
      inFlight = false;
    },
    cancel() {
      pending = null;
      inFlight = false;
    },
    getPending() {
      return pending ? { ...pending } : null;
    },
    /**
     * @param {string} currentSha
     * @param {string} [currentWorkspace]
     * @returns {{ allowed: boolean, expectedSha: string, reason: string }}
     */
    confirm(currentSha, currentWorkspace = '') {
      if (inFlight || !pending) {
        return { allowed: false, expectedSha: '', reason: 'No pending Production confirmation.' };
      }
      if (pending.workspace && String(currentWorkspace || '').trim() !== pending.workspace) {
        pending = null;
        inFlight = false;
        return {
          allowed: false,
          expectedSha: '',
          reason: 'Blocked: active workspace changed since confirmation was opened.',
        };
      }
      const cleanCurrent = String(currentSha || '').trim().toLowerCase();
      if (!cleanCurrent || cleanCurrent !== pending.remoteSha) {
        pending = null;
        inFlight = false;
        return {
          allowed: false,
          expectedSha: '',
          reason: 'Blocked: target commit SHA changed since confirmation was opened.',
        };
      }
      const expectedSha = pending.remoteSha;
      pending = null;
      inFlight = true;
      return { allowed: true, expectedSha, reason: '' };
    },
    finish() {
      inFlight = false;
    },
  };
}

/**
 * Industry-standard CI strategy options exposed in Settings -> GitHub.
 * Workflow file generation is handled separately (PR 4).
 */
export const CI_STRATEGY_OPTIONS = [
  {
    id: /** @type {'keep_existing'} */ ('keep_existing'),
    label: 'Keep existing',
    description: 'Use the CI workflows already in this repository.',
  },
  {
    id: /** @type {'basic'} */ ('basic'),
    label: 'Basic (lint, types, unit tests)',
    description: 'Fast checks on every pull request and base branch push.',
  },
  {
    id: /** @type {'standard'} */ ('standard'),
    label: 'Standard (+ build, secret scan)',
    description: 'Adds production build verification and secret scanning.',
  },
  {
    id: /** @type {'strict'} */ ('strict'),
    label: 'Strict (+ browser smoke, dep audit)',
    description: 'Adds browser smoke tests and dependency vulnerability audit.',
  },
];

/**
 * Parses `gh auth login --web` output to extract the one-time device code,
 * browser verification URL, and whether the `workflow` scope is requested.
 *
 * @param {string} rawText
 * @returns {{ code: string, verificationUrl: string, hasWorkflowScope: boolean }}
 */
export function parseGhDeviceLoginOutput(rawText) {
  const text = String(rawText || '').replace(/\x1b\[[0-9;]*m/g, '');
  const codeMatch = text.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i)
    || text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
  const urlMatch = text.match(/https:\/\/github\.com\/login\/device[^\s)'"<>]*/i);
  return {
    code: codeMatch ? codeMatch[1].toUpperCase() : '',
    verificationUrl: urlMatch ? urlMatch[0] : '',
    hasWorkflowScope: /\bworkflow\b/i.test(text),
  };
}

/**
 * Returns a cross-platform install command and official download link for
 * `gh` (GitHub CLI) or `gcloud` (Google Cloud CLI).
 *
 * @param {'gh' | 'gcloud'} tool
 * @param {string} [platform]
 * @returns {{ tool: 'gh' | 'gcloud', label: string, command: string, url: string }}
 */
export function getCliInstallCommand(tool, platform = 'darwin') {
  const os = String(platform || '').toLowerCase();
  if (tool === 'gh') {
    if (os === 'win32') {
      return {
        tool: 'gh',
        label: 'Install GitHub CLI (Windows)',
        command: 'winget install --id GitHub.cli',
        url: 'https://cli.github.com/',
      };
    }
    if (os === 'linux') {
      return {
        tool: 'gh',
        label: 'Install GitHub CLI (Linux)',
        command: 'sudo apt install gh',
        url: 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md',
      };
    }
    return {
      tool: 'gh',
      label: 'Install GitHub CLI (macOS)',
      command: 'brew install gh',
      url: 'https://cli.github.com/',
    };
  }
  if (os === 'win32') {
    return {
      tool: 'gcloud',
      label: 'Install Google Cloud CLI (Windows)',
      command: 'winget install Google.CloudSDK',
      url: 'https://cloud.google.com/sdk/docs/install#windows',
    };
  }
  if (os === 'linux') {
    return {
      tool: 'gcloud',
      label: 'Install Google Cloud CLI (Linux)',
      command: 'curl https://sdk.cloud.google.com | bash',
      url: 'https://cloud.google.com/sdk/docs/install#linux',
    };
  }
  return {
    tool: 'gcloud',
    label: 'Install Google Cloud CLI (macOS)',
    command: 'brew install --cask google-cloud-sdk',
    url: 'https://cloud.google.com/sdk/docs/install#mac',
  };
}

/**
 * Picks the single clear "next action" for the Publish popover based strictly
 * on which steps are linked and what state each step is in.
 *
 * @param {{
 *   githubConnected?: boolean,
 *   hasOpenPr?: boolean,
 *   prChecksGreen?: boolean,
 *   hasDirtyOrAhead?: boolean,
 *   stageLinked?: boolean,
 *   stageAllowed?: boolean,
 *   stageDone?: boolean,
 *   stageReason?: string,
 *   prodLinked?: boolean,
 *   prodAllowed?: boolean,
 *   prodDone?: boolean,
 *   prodReason?: string,
 * }} input
 * @returns {{
 *   id: 'connect' | 'send_pr' | 'wait_ci' | 'merge_pr' | 'deploy_stage' | 'promote_prod' | 'done',
 *   label: string,
 *   reason: string,
 *   blocked: boolean,
 * }}
 */
export function resolvePublishNextAction({
  githubConnected = false,
  hasOpenPr = false,
  prChecksGreen = false,
  hasDirtyOrAhead = false,
  stageLinked = false,
  stageAllowed = false,
  stageDone = false,
  stageReason = '',
  prodLinked = false,
  prodAllowed = false,
  prodDone = false,
  prodReason = '',
} = {}) {
  if (!githubConnected) {
    return {
      id: /** @type {'connect'} */ ('connect'),
      label: 'Connect Provider',
      reason: 'Connect GitHub to open PRs and run checks.',
      blocked: false,
    };
  }
  if (hasOpenPr && !prChecksGreen) {
    return {
      id: /** @type {'wait_ci'} */ ('wait_ci'),
      label: 'Check PR CI',
      reason: 'Waiting for required GitHub checks to pass before merging.',
      blocked: true,
    };
  }
  if (hasOpenPr && prChecksGreen) {
    return {
      id: /** @type {'merge_pr'} */ ('merge_pr'),
      label: 'Merge PR',
      reason: 'All PR checks passed. Merge to update the base branch.',
      blocked: false,
    };
  }
  if (hasDirtyOrAhead) {
    return {
      id: /** @type {'send_pr'} */ ('send_pr'),
      label: 'Send to GitHub (PR)',
      reason: 'Push your changes and open a pull request.',
      blocked: false,
    };
  }
  if (stageLinked && !stageDone) {
    if (stageAllowed) {
      return {
        id: /** @type {'deploy_stage'} */ ('deploy_stage'),
        label: 'Deploy to Staging',
        reason: 'Checks passed on this commit. Deploy to Staging next.',
        blocked: false,
      };
    }
    return {
      id: /** @type {'deploy_stage'} */ ('deploy_stage'),
      label: 'Staging blocked',
      reason: stageReason || 'Staging is blocked until its gate passes.',
      blocked: true,
    };
  }
  if (prodLinked && !prodDone) {
    if (prodAllowed) {
      return {
        id: /** @type {'promote_prod'} */ ('promote_prod'),
        label: 'Promote to Production',
        reason: 'Ready to promote this verified commit to Production.',
        blocked: false,
      };
    }
    return {
      id: /** @type {'promote_prod'} */ ('promote_prod'),
      label: 'Production blocked',
      reason: prodReason || 'Production is blocked until its gate passes.',
      blocked: true,
    };
  }
  return {
    id: /** @type {'done'} */ ('done'),
    label: 'Up to date',
    reason: 'Everything linked is current for this commit.',
    blocked: false,
  };
}

/**
 * Extracts an explicit `KEY=VALUE` push-override flag hinted by a local `pre-push` hook error.
 * 100% project-agnostic — never hardcodes any repository's env var name.
 *
 * @param {string} rawError
 * @returns {{ key: string, value: string, pair: string } | null}
 */
export function extractPrePushEnvHint(rawError) {
  const text = String(rawError || '');
  if (!text) return null;
  // Prefer explicit instructions ("Set FOO=1", "export FOO=true", "with FOO=1")
  const explicit = text.match(/(?:set|export|with|pass)\s+([A-Z][A-Z0-9_]{2,})=([A-Za-z0-9._-]+)/i);
  if (explicit) {
    return { key: explicit[1], value: explicit[2], pair: `${explicit[1]}=${explicit[2]}` };
  }
  // Fallback: any ALL_CAPS env assignment matching *ALLOW* / *PUSH* / *FORCE* / *SKIP*
  const fallback = text.match(/\b([A-Z][A-Z0-9_]*(?:ALLOW|PUSH|APPROV|ENABLE)[A-Z0-9_]*)=([A-Za-z0-9._-]+)/);
  if (fallback) {
    return { key: fallback[1], value: fallback[2], pair: `${fallback[1]}=${fallback[2]}` };
  }
  return null;
}
