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
      provider: '',
      authPrincipal: '',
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
 *   releaseState?: { steps?: { deploy_prod?: { enabled?: boolean, reason?: string } } } | null,
 * }} input
 */
export function resolveDeployRows({
  stageWf = '',
  prodWf = '',
  gates = {},
  steps = {},
  gateResult = null,
  releaseState = null,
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

  // SOT: when remote releaseState is available, NEVER lock Production behind a local
  // `full_verify` / `fast_check` laptop run — promote strictly on remote verified state.
  const rsProd = releaseState?.steps?.deploy_prod;
  const checksStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
  let productionLockedReason = '';
  if (rsProd && typeof rsProd.enabled === 'boolean') {
    productionLockedReason = rsProd.enabled ? '' : String(rsProd.reason || 'Production promotion is currently locked.');
  } else if (checksStep && steps[checksStep]?.status !== 'passed') {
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

const CORE_WIF_VARS = ['GCP_WIF_PROVIDER', 'GCP_DEPLOY_SA', 'GCP_PROJECT_ID'];

/**
 * Pure 3-state resolver for the "Link GitHub -> Google Cloud (Keyless WIF)" card.
 * Compares names only for secrets — never accepts, reads, or returns secret values.
 * @param {{
 *   repoSlug?: string,
 *   projectId?: string,
 *   region?: string,
 *   existingVars?: Record<string, string>,
 *   existingSecrets?: string[],
 *   requiredVars?: string[],
 *   requiredSecrets?: string[],
 *   secretsSettingsUrl?: string,
 * }} [options]
 */
export function resolveWifLinkCardState({
  repoSlug = '',
  projectId = '',
  region = '',
  existingVars = {},
  existingSecrets = [],
  requiredVars = [],
  requiredSecrets = [],
  secretsSettingsUrl = '',
} = {}) {
  const varsMap = existingVars && typeof existingVars === 'object' ? existingVars : {};
  const varNameSet = new Set(Object.keys(varsMap).map((k) => String(k || '').trim()).filter(Boolean));
  const secretNameSet = new Set(
    (Array.isArray(existingSecrets) ? existingSecrets : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean),
  );

  const hasCoreWifVars = CORE_WIF_VARS.every((v) => varNameSet.has(v));
  const allRequiredVars = Array.from(
    new Set([...CORE_WIF_VARS, ...(Array.isArray(requiredVars) ? requiredVars : [])].filter(Boolean)),
  );
  const missingVars = allRequiredVars.filter((v) => !varNameSet.has(v));
  const missingSecrets = Array.from(
    new Set((Array.isArray(requiredSecrets) ? requiredSecrets : []).map((s) => String(s || '').trim()).filter(Boolean)),
  ).filter((s) => !secretNameSet.has(s));

  /** @type {string[]} */
  const driftWarnings = [];
  if (projectId && varsMap.GCP_PROJECT_ID && varsMap.GCP_PROJECT_ID !== projectId) {
    driftWarnings.push(
      `Existing GCP_PROJECT_ID (${varsMap.GCP_PROJECT_ID}) differs from selected project (${projectId}).`,
    );
  }
  if (region && varsMap.GCP_REGION && varsMap.GCP_REGION !== region) {
    driftWarnings.push(
      `Existing GCP_REGION (${varsMap.GCP_REGION}) differs from selected region (${region}).`,
    );
  }

  /** @type {'unlinked' | 'missing_secrets' | 'linked'} */
  const state = !hasCoreWifVars
    ? 'unlinked'
    : missingSecrets.length > 0
      ? 'missing_secrets'
      : 'linked';

  const cleanRepo = String(repoSlug || '').trim();
  const fallbackSettingsUrl =
    cleanRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)
      ? `https://github.com/${cleanRepo}/settings/secrets/actions`
      : '';

  return {
    state,
    hasCoreWifVars,
    repoSlug: cleanRepo,
    projectId: String(varsMap.GCP_PROJECT_ID || projectId || '').trim(),
    region: String(varsMap.GCP_REGION || region || '').trim(),
    deploySa: String(varsMap.GCP_DEPLOY_SA || '').trim(),
    wifProvider: String(varsMap.GCP_WIF_PROVIDER || '').trim(),
    missingVars,
    missingSecrets,
    driftWarnings,
    secretsSettingsUrl: String(secretsSettingsUrl || fallbackSettingsUrl).trim(),
  };
}

/**
 * Pure preview model for the one-time "Link GitHub -> Google Cloud (Keyless WIF)" confirmation card.
 * Enforces strict repo scoping (`attribute.repository == "<owner>/<repo>"`), zero JSON keys,
 * and excludes `roles/owner` and `roles/editor`.
 * @param {{
 *   repoSlug?: string,
 *   projectId?: string,
 *   region?: string,
 *   baseBranch?: string,
 *   deploySaName?: string,
 *   extraVars?: string[],
 * }} [options]
 */
export function buildRepoScopedWifPreview({
  repoSlug = '',
  projectId = '',
  region = '',
  baseBranch = 'main',
  deploySaName = '',
  extraVars = [],
} = {}) {
  const cleanRepo = String(repoSlug || '').trim();
  const validRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo);
  const cleanProject = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanBase = String(baseBranch || 'main').trim() || 'main';
  if (!validRepo) {
    return {
      ok: false,
      error: 'Connect a valid GitHub repository (owner/repo) first.',
      usesJsonKeys: false,
      forbiddenRolesExcluded: ['roles/owner', 'roles/editor'],
      oidcCondition: '',
      variables: [],
      items: [],
    };
  }
  const slugSuffix =
    cleanRepo
      .split('/')[1]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 14) || 'app';
  const saName = String(deploySaName || `pg-deploy-${slugSuffix}`).trim();
  const oidcCondition = `attribute.repository == "${cleanRepo}"`;
  const variables = Array.from(
    new Set([
      ...CORE_WIF_VARS,
      ...(cleanRegion ? ['GCP_REGION'] : []),
      ...(Array.isArray(extraVars) ? extraVars.map((v) => String(v || '').trim()).filter(Boolean) : []),
    ]),
  );

  return {
    ok: true,
    repoSlug: cleanRepo,
    projectId: cleanProject,
    region: cleanRegion,
    baseBranch: cleanBase,
    deploySaName: saName,
    usesJsonKeys: false,
    forbiddenRolesExcluded: ['roles/owner', 'roles/editor'],
    oidcCondition,
    variables,
    items: [
      `Workload Identity Pool + GitHub OIDC Provider restricted strictly to ${oidcCondition}`,
      `Dedicated least-privilege deploy Service Account (${saName}) — no roles/owner, no roles/editor, zero JSON keys`,
      `roles/iam.workloadIdentityUser binding locked strictly to ${cleanRepo}`,
      `Non-secret GitHub Actions Variables: ${variables.join(', ')}`,
    ],
  };
}

const STRICT_CONVENTIONAL_TITLE_RE =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._-]+\))?!?: [a-z0-9].*/;
const CONVENTIONAL_PREFIX_RE =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\/|$)/i;

/**
 * Generates a strict lowercase Conventional Commit PR title automatically from the
 * latest commit subject or branch name so the user never has to type it manually.
 * @param {{ branch?: string, baseBranch?: string, headCommit?: string }} [input]
 * @returns {string}
 */
export function suggestConventionalPrTitle({
  branch = '',
  baseBranch = 'main',
  headCommit = '',
} = {}) {
  const cleanCommit = String(headCommit || '')
    .trim()
    .replace(/^[0-9a-f]{7,40}\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (STRICT_CONVENTIONAL_TITLE_RE.test(cleanCommit)) {
    return cleanCommit;
  }

  const lowerCommit = cleanCommit
    .replace(/^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?(!)?:\s*/i, (_, t, s, b) => {
      const scope = s ? String(s).toLowerCase().replace(/[^a-z0-9._()-]/g, '-') : '';
      return `${String(t).toLowerCase()}${scope}${b || ''}: `;
    });
  if (STRICT_CONVENTIONAL_TITLE_RE.test(lowerCommit)) {
    return lowerCommit;
  }

  const cleanBranch = String(branch || '').trim();
  const cleanBase = String(baseBranch || 'main').trim() || 'main';
  if (
    cleanBranch &&
    cleanBranch !== cleanBase &&
    cleanBranch !== 'main' &&
    cleanBranch !== 'master' &&
    cleanBranch !== 'uninitialized' &&
    !cleanBranch.startsWith('HEAD@')
  ) {
    const m = cleanBranch.match(CONVENTIONAL_PREFIX_RE);
    const type = m ? m[1].toLowerCase() : 'feat';
    const rest = cleanBranch
      .replace(/^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)\//i, '')
      .replace(/[-_/]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (rest && /^[a-z0-9]/.test(rest)) {
      return `${type}: ${rest}`;
    }
  }

  if (cleanCommit) {
    const normalized = cleanCommit.toLowerCase().replace(/^[^a-z0-9]+/, '');
    if (normalized) {
      return `chore: ${normalized}`;
    }
  }

  return 'chore: update changes';
}

/**
 * Strips real ANSI escape sequences (`\x1b[...m`) and literal caret-escaped forms
 * (`^[[36;1m`, `^[[0m`) that GitHub Actions logs occasionally emit.
 * @param {string} text
 * @returns {string}
 */
export function stripLogAnsi(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\^\[\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r/g, '');
}

/**
 * Detects PostgreSQL permission-denied errors (`42501`) in deploy logs so PipeGravity
 * can show a clear inline card and a least-privilege "Fix DB Grant in Chat" prompt
 * (100% project-agnostic — no hardcoded DBs, roles, or tables).
 *
 * @param {string} errorText
 * @returns {{ matched: boolean, kind: string, target: string, code: string }}
 */
export function parseDbPermissionDeniedError(errorText) {
  const clean = stripLogAnsi(String(errorText || ''));
  const m = clean.match(/permission denied for\s+(table|schema|relation|sequence|database|function)\s+["'`]?([a-zA-Z0-9_.-]+)["'`]?/i);
  if (!m) {
    return { matched: false, kind: '', target: '', code: '' };
  }
  return {
    matched: true,
    kind: m[1].toLowerCase(),
    target: m[2],
    code: '42501',
  };
}

/**
 * Classifies `Required check '<name>' is missing` / `not found` / `still pending` deploy
 * errors so PipeGravity shows "Waiting for CI — not a code error" instead of a generic
 * failure when CI on the same commit is still queued or running.
 *
 * @param {string} errorText
 * @param {{
 *   baseBranch?: string,
 *   headSha?: string,
 *   activeCiRun?: { status?: string, url?: string, databaseId?: number | string } | null,
 * }} [ctx]
 */
export function classifyMissingRequiredCheckError(errorText, ctx = {}) {
  const clean = stripLogAnsi(String(errorText || ''));
  const m = clean.match(
    /Required\s+check\s+['"`]?([^'"`\n]+?)['"`]?\s+(?:is\s+missing|was\s+not\s+found|not\s+found|is\s+still\s+pending|still\s+pending)/i,
  );
  if (!m || !m[1]) {
    return {
      matched: false,
      classification: /** @type {'other'} */ ('other'),
      checkName: '',
      title: '',
      message: '',
      actionLabel: '',
      runUrl: '',
    };
  }
  const checkName = m[1].trim();
  const branch = String(ctx.baseBranch || 'main').trim() || 'main';
  const shortSha = String(ctx.headSha || '').trim().slice(0, 8);
  const shaNote = shortSha ? ` (${shortSha})` : '';
  const activeSt = String(ctx.activeCiRun?.status || '').toLowerCase();
  const ciStillRunning = Boolean(
    ctx.activeCiRun &&
      (activeSt === 'queued' || activeSt === 'in_progress' || activeSt === 'waiting' || activeSt === 'pending'),
  );
  if (ciStillRunning) {
    return {
      matched: true,
      classification: /** @type {'waiting_for_ci'} */ ('waiting_for_ci'),
      checkName,
      title: 'Waiting for CI — not a code error',
      message: `Check '${checkName}' hasn't finished yet on ${branch}${shaNote}. Wait for the active CI run to pass, then deploy.`,
      actionLabel: 'Open CI Run',
      runUrl: String(ctx.activeCiRun?.url || '').trim(),
    };
  }
  return {
    matched: true,
    classification: /** @type {'missing_ci_check'} */ ('missing_ci_check'),
    checkName,
    title: `Required check missing on ${branch}`,
    message: `No CI run produced '${checkName}' for this commit${shaNote}. Check the workflow trigger or branch-protection check name mismatch.`,
    actionLabel: 'Open CI Workflows',
    runUrl: String(ctx.activeCiRun?.url || '').trim(),
  };
}

/**
 * Extracts the exact failing job name, step name, error line(s), optional warnings,
 * and missing secret names (never values) from `gh run view <id> --log-failed` output.
 * Handles GitHub Actions tab-separated `<job>\t<step>\t<timestamp> <message>` lines.
 * @param {string} rawLog
 */
export function parseGhFailedRunLog(rawLog) {
  const lines = stripLogAnsi(rawLog)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  let jobName = '';
  let stepName = '';
  /** @type {string[]} */
  const strongErrorLines = [];
  /** @type {string[]} */
  const weakErrorLines = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const fallbackLines = [];
  /** @type {Set<string>} */
  const missingSecrets = new Set();

  for (const raw of lines) {
    const parts = raw.split('\t');
    let j = '';
    let s = '';
    let msg = raw;
    if (parts.length >= 3) {
      j = parts[0].trim();
      s = parts[1].trim();
      msg = parts.slice(2).join('\t').trim();
    }
    // Strip leading BOM / ISO timestamp if present
    msg = msg.replace(/^\ufeff/, '').replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, '').trim();
    if (!msg) continue;
    // Ignore harmless shell cleanup / teardown markers
    if (/^##\[(group|endgroup|command)\]/i.test(msg)) continue;
    if (/^Post job cleanup/i.test(s)) continue;
    if (/57P01|terminating connection due to administrator command/i.test(msg)) continue;

    // Collect ::warning:: annotations separately — never treat them as step failures
    if (/^(?:::warning[^:]*::|##\[warning\])/i.test(msg)) {
      const warnText = msg.replace(/^(?:::warning[^:]*::|##\[warning\])\s*/i, '').trim();
      if (warnText && !warnings.includes(warnText)) warnings.push(warnText);
      continue;
    }

    // Detect missing secret NAMES only (never values)
    for (const sm of msg.matchAll(/\bsecrets\.([A-Z_][A-Z0-9_]*)\b/g)) {
      if (sm[1] !== 'GITHUB_TOKEN') missingSecrets.add(sm[1]);
    }
    const missingNamed = msg.match(/\b(?:missing|unset|required)\s+(?:github\s+)?secret[s]?[:\s]+([A-Z][A-Z0-9_,\s]{2,})/i);
    if (missingNamed && missingNamed[1]) {
      for (const tok of missingNamed[1].split(/[,\s]+/)) {
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(tok)) missingSecrets.add(tok);
      }
    }

    if (!jobName && j) jobName = j;
    if (!stepName && s) stepName = s;

    // Skip echoed shell script lines like `echo "ERROR: ..."` or `Run ...`
    const isEchoedShellLine = /^(?:echo\s+|Run\s+|shell:\s+|env:\s*)/i.test(msg);
    if (isEchoedShellLine) continue;

    const isStrongError =
      /^(?:##\[error\]|ERROR:|FAIL\b|Error:|FATAL:|AssertionError:|TypeError:|SyntaxError:|ReferenceError:)/i.test(msg) ||
      /##\[error\]/i.test(msg);
    const isWeakError =
      /\b(error|failed|failure|fatal|exception|not found|denied|missing|exit code [1-9])\b/i.test(msg);

    if (isStrongError) {
      if (j) jobName = j;
      if (s) stepName = s;
      const cleaned = msg.replace(/^##\[error\]\s*/i, '').trim();
      if (cleaned && !strongErrorLines.includes(cleaned)) {
        strongErrorLines.push(cleaned);
      }
    } else if (isWeakError) {
      if (j) jobName = j;
      if (s) stepName = s;
      if (!weakErrorLines.includes(msg)) {
        weakErrorLines.push(msg);
      }
    } else {
      fallbackLines.push(msg);
    }
  }

  const picked = (
    strongErrorLines.length > 0
      ? strongErrorLines
      : weakErrorLines.length > 0
        ? weakErrorLines
        : fallbackLines.slice(-3)
  ).slice(0, 10);
  const summary = picked[0] || lines.slice(-1)[0] || 'Workflow run failed (no error lines extracted).';
  return {
    jobName,
    stepName,
    errorLines: picked,
    warnings,
    missingSecrets: Array.from(missingSecrets).sort(),
    summary,
  };
}

/**
 * Builds the structured "Fix in Chat" prompt for a failed GitHub Actions CI or Deploy run.
 * Includes run metadata, failing step/error lines, re-trigger instructions, and strict safety boundaries.
 * Never includes or requests secret values.
 * @param {{
 *   workflowName?: string,
 *   runId?: string | number,
 *   runUrl?: string,
 *   branch?: string,
 *   prNumber?: string | number,
 *   commitSha?: string,
 *   jobName?: string,
 *   stepName?: string,
 *   errorLines?: string[],
 *   fastCheck?: string,
 *   missingSecrets?: string[],
 *   secretsSettingsUrl?: string,
 * }} [input]
 * @returns {string}
 */
export function buildWorkflowFixInChatPrompt({
  workflowName = 'workflow',
  runId = '',
  runUrl = '',
  branch = '',
  prNumber = '',
  commitSha = '',
  jobName = '',
  stepName = '',
  errorLines = [],
  fastCheck = '',
  missingSecrets = [],
  secretsSettingsUrl = '',
} = {}) {
  const cleanId = String(runId || '').trim();
  const cleanUrl = String(runUrl || '').trim();
  const cleanSha = String(commitSha || '').trim();
  const headerLines = [
    `GitHub Actions run failed — please fix the root cause and re-trigger.`,
    `- **Workflow:** ${workflowName || 'workflow'}`,
    ...(branch ? [`- **Branch:** \`${branch}\``] : []),
    ...(prNumber ? [`- **PR:** #${String(prNumber).replace(/^#/, '')}`] : []),
    ...(cleanSha ? [`- **Commit:** \`${cleanSha.slice(0, 7)}\``] : []),
    ...(cleanId ? [`- **Run ID:** \`${cleanId}\``] : []),
    ...(cleanUrl ? [`- **Run URL:** ${cleanUrl}`] : []),
    ...(jobName ? [`- **Job:** ${jobName}`] : []),
    ...(stepName ? [`- **Failing Step:** ${stepName}`] : []),
  ];

  const errBlock =
    Array.isArray(errorLines) && errorLines.length > 0
      ? `\n### Extracted Error Lines\n\`\`\`\n${errorLines.slice(0, 10).join('\n')}\n\`\`\``
      : '';

  const secretNotice =
    Array.isArray(missingSecrets) && missingSecrets.length > 0
      ? `\n### Missing Secret Names (add in GitHub Settings — never paste values in chat)\n- ${missingSecrets.join(', ')}${secretsSettingsUrl ? `\n- Link: ${secretsSettingsUrl}` : ''}`
      : '';

  const rerunCmd = cleanId
    ? `\`gh run rerun ${cleanId} --failed\``
    : `\`gh workflow run ${workflowName || '<workflow>'}\``;
  const checkInstruction = fastCheck
    ? `Run \`${fastCheck}\` locally after code edits`
    : 'Run the repo’s configured fast check locally after code edits';

  return `${headerLines.join('\n')}${errBlock}${secretNotice}

### Required Steps
1. Read and follow \`AGENTS.md\` and matching \`.agents/skills/*/SKILL.md\` before editing.
2. Fix the root cause cleanly. **NEVER read, print, or ask for secret values in chat** — if a secret is missing, stop and link the user to GitHub Settings → Secrets and variables → Actions.
3. ${checkInstruction}, show the exact diff before pushing, and **re-run only failed jobs** once approved (${rerunCmd}).
4. **STOP and ask for explicit owner approval** before modifying security approvals, hash-pinned baselines, RLS policies, coverage thresholds, lint/TS rules, or Production.`;
}

/**
 * Pure check deciding whether the Publish popover should auto-poll GitHub Actions status.
 * Returns true only while a Staging/Production run is queued/in_progress/waiting or PR checks are pending.
 * @param {{
 *   stageRun?: { status?: string, conclusion?: string } | null,
 *   prodRun?: { status?: string, conclusion?: string } | null,
 *   rollbackRun?: { status?: string, conclusion?: string } | null,
 *   ci?: { pending?: number } | null,
 *   releaseState?: { activeGlobalRun?: { target?: string } | null, steps?: { target_ci?: { status?: string }, deploy_stage?: { badge?: string }, deploy_prod?: { badge?: string }, rollback_prod?: { status?: string } } } | null,
 * } | null | undefined} status
 * @returns {boolean}
 */
export function shouldAutoPollCiRun(status) {
  if (!status || typeof status !== 'object') return false;
  const isActive = (s) => {
    const lower = String(s || '').trim().toLowerCase();
    return Boolean(lower && lower !== 'completed');
  };
  if (isActive(status.stageRun?.status)) return true;
  if (isActive(status.prodRun?.status)) return true;
  if (isActive(status.rollbackRun?.status)) return true;
  if (Number(status.ci?.pending || 0) > 0) return true;
  if (status.releaseState?.activeGlobalRun) return true;
  if (status.releaseState?.steps?.target_ci?.status === 'running') return true;
  if (status.releaseState?.steps?.rollback_prod?.status === 'running') return true;
  if (status.releaseState?.steps?.deploy_stage?.badge === 'Waiting for CI') return true;
  if (status.releaseState?.steps?.deploy_prod?.badge === 'Waiting for Staging') return true;
  const targetCiSt = String(status.releaseState?.steps?.target_ci?.status || '').toLowerCase();
  if (targetCiSt === 'waiting' || targetCiSt === 'starting') return true;
  return false;
}

/**
 * Formats an elapsed duration in seconds cleanly (`4s`, `1m 12s`, `2m 08s`).
 * @param {number} elapsedSec
 * @returns {string}
 */
export function formatElapsedTimer(elapsedSec) {
  const sec = Math.max(0, Math.floor(Number(elapsedSec) || 0));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

/**
 * Shared 5-state button state machine for Publish steps:
 * - `blocked`   : disabled, muted, ALWAYS includes a concise inline reason
 * - `ready`     : enabled primary CTA with clear action verb
 * - `running`   : disabled (prevents double-submit), active present-participle label + elapsed timer
 * - `succeeded` : green badge with short SHA / timestamp + optional link
 * - `failed`    : red badge with concise error reason + retry & Fix-in-Chat flags
 *
 * @param {{
 *   stepLabel: string,
 *   runningLabel: string,
 *   allowed?: boolean,
 *   blockedReason?: string,
 *   running?: boolean,
 *   elapsedSec?: number,
 *   otherStepRunning?: boolean,
 *   otherStepLabel?: string,
 *   succeeded?: boolean,
 *   succeededSha?: string,
 *   succeededAt?: string,
 *   failed?: boolean,
 *   errorReason?: string,
 *   runUrl?: string,
 * }} input
 */
export function resolvePublishButtonState({
  stepLabel,
  runningLabel,
  allowed = true,
  blockedReason = '',
  running = false,
  elapsedSec = 0,
  otherStepRunning = false,
  otherStepLabel = '',
  succeeded = false,
  succeededSha = '',
  succeededAt = '',
  failed = false,
  errorReason = '',
  runUrl = '',
}) {
  if (running) {
    const timer = formatElapsedTimer(elapsedSec);
    return {
      state: /** @type {'running'} */ ('running'),
      label: `${runningLabel} (${timer})`,
      badge: 'Running',
      disabled: true,
      reason: '',
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: false,
    };
  }
  if (otherStepRunning) {
    return {
      state: /** @type {'blocked'} */ ('blocked'),
      label: stepLabel,
      badge: 'Waiting',
      disabled: true,
      reason: otherStepLabel
        ? `Waiting for ${otherStepLabel} to finish.`
        : 'Another step is currently running in this workspace.',
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: false,
    };
  }
  if (failed) {
    return {
      state: /** @type {'failed'} */ ('failed'),
      label: 'Re-run',
      badge: 'Failed',
      disabled: !allowed,
      reason: String(errorReason || blockedReason || 'Previous run failed.').trim(),
      runUrl: String(runUrl || ''),
      canFixInChat: true,
      canRerun: allowed,
    };
  }
  if (succeeded) {
    const shortSha = String(succeededSha || '').trim().slice(0, 8);
    const badgeParts = [shortSha ? `${shortSha} ✓` : 'Done ✓'];
    if (succeededAt) badgeParts.push(String(succeededAt).trim());
    return {
      state: /** @type {'succeeded'} */ ('succeeded'),
      label: 'Re-run',
      badge: badgeParts.join(' · '),
      disabled: !allowed,
      reason: '',
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: allowed,
    };
  }
  if (!allowed) {
    return {
      state: /** @type {'blocked'} */ ('blocked'),
      label: stepLabel,
      badge: 'Locked',
      disabled: true,
      reason: String(blockedReason || 'Waiting for required prerequisite before running.').trim(),
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: false,
    };
  }
  return {
    state: /** @type {'ready'} */ ('ready'),
    label: stepLabel,
    badge: 'Ready',
    disabled: false,
    reason: '',
    runUrl: String(runUrl || ''),
    canFixInChat: false,
    canRerun: false,
  };
}

/**
 * Returns true if a shell step command queues a GitHub Actions workflow (`gh workflow run ...`)
 * whose exit code 0 only confirms queueing — NOT workflow completion.
 * @param {string} cmd
 * @returns {boolean}
 */
export function isGhWorkflowDispatchCommand(cmd) {
  return /\bgh\s+workflow\s+run\b/i.test(String(cmd || ''));
}

/**
 * Extracts a numeric GitHub Actions run ID from command stdout/stderr logs.
 * @param {string} logText
 * @returns {string}
 */
export function extractGhActionsRunId(logText) {
  const m = String(logText || '').match(/\/actions\/runs\/(\d+)/i);
  return m && m[1] ? m[1] : '';
}

/**
 * Finds an already queued or running GitHub Actions workflow run so PipeGravity
 * never double-dispatches a duplicate deploy while one is still active.
 *
 * @param {Array<{ databaseId?: number | string, status?: string, url?: string }> | null | undefined} runs
 */
export function findActiveWorkflowRun(runs) {
  if (!Array.isArray(runs)) return null;
  return (
    runs.find((r) => {
      const st = String(r?.status || '').toLowerCase();
      return st === 'queued' || st === 'in_progress' || st === 'waiting' || st === 'pending';
    }) || null
  );
}

/**
 * Extracts workflow filename and optional `--ref <branch>` from a `gh workflow run ...` command.
 * Project-agnostic; returns empty fields if not a GitHub Actions dispatch command.
 *
 * @param {string} cmd
 * @param {string} [fallbackRef]
 * @returns {{ file: string, ref: string }}
 */
export function parseGhWorkflowRunCommand(cmd, fallbackRef = '') {
  const s = String(cmd || '').trim();
  const wfMatch = s.match(/\bgh\s+workflow\s+run\s+([^\s]+)/i);
  if (!wfMatch || !wfMatch[1]) return { file: '', ref: '' };
  const file = wfMatch[1].replace(/^["']|["']$/g, '').trim();
  const refMatch = s.match(/(?:--ref|-r)(?:=|\s+)([^\s]+)/i);
  const ref = (refMatch && refMatch[1] ? refMatch[1].replace(/^["']|["']$/g, '') : String(fallbackRef || '')).trim();
  return { file, ref };
}

/**
 * Resolves the deploy workflow file and branch dynamically from either `workflows.{stage,prod}`
 * or the configured `gates.{deployStage,deployStageFast,deployProd}` command string.
 *
 * @param {{
 *   baseBranch?: string,
 *   workflows?: { stage?: { file?: string, ref?: string } | null, prod?: { file?: string, ref?: string } | null } | null,
 *   gates?: { deployStage?: string, deployStageFast?: string, deployProd?: string },
 * } | null | undefined} stack
 * @param {'stage' | 'prod'} target
 * @returns {{ file: string, ref: string, source: 'workflows' | 'gate' | 'none' }}
 */
export function resolveDeployWorkflowTarget(stack, target) {
  const baseBranch = String(stack?.baseBranch || '').trim();
  const wf = target === 'prod' ? stack?.workflows?.prod : stack?.workflows?.stage;
  if (wf?.file) {
    return {
      file: String(wf.file).trim(),
      ref: String(wf.ref || baseBranch).trim(),
      source: 'workflows',
    };
  }
  const gateCmd =
    target === 'prod'
      ? stack?.gates?.deployProd || ''
      : stack?.gates?.deployStage || stack?.gates?.deployStageFast || '';
  const parsed = parseGhWorkflowRunCommand(gateCmd, baseBranch);
  if (parsed.file) {
    return { file: parsed.file, ref: parsed.ref, source: 'gate' };
  }
  return { file: '', ref: '', source: 'none' };
}

/**
 * Detects when Staging already uses keyless GitHub Actions (`gh workflow run <file>`)
 * while Production still points to a legacy local script (which may fail without local
 * `DATABASE_URL` / `PGHOST`). Returns a safe 1-click upgrade suggestion.
 *
 * @param {{
 *   baseBranch?: string,
 *   workflows?: { stage?: { file?: string, ref?: string } | null, prod?: { file?: string, ref?: string } | null } | null,
 *   gates?: { deployStage?: string, deployStageFast?: string, deployProd?: string },
 * } | null | undefined} stack
 * @returns {{
 *   needsUpgrade: boolean,
 *   workflowFile: string,
 *   ref: string,
 *   currentProdCmd: string,
 *   suggestedProdCmd: string,
 *   reason: string,
 * }}
 */
export function detectProdWifUpgradeOpportunity(stack) {
  const stageTarget = resolveDeployWorkflowTarget(stack, 'stage');
  const prodTarget = resolveDeployWorkflowTarget(stack, 'prod');
  const currentProdCmd = String(stack?.gates?.deployProd || '').trim();
  if (!stageTarget.file || prodTarget.file || !currentProdCmd) {
    return {
      needsUpgrade: false,
      workflowFile: '',
      ref: '',
      currentProdCmd,
      suggestedProdCmd: '',
      reason: '',
    };
  }
  const ref = stageTarget.ref || String(stack?.baseBranch || 'main').trim() || 'main';
  const stageCmd = String(stack?.gates?.deployStage || stack?.gates?.deployStageFast || '');
  // Preserve target flag style dynamically if Staging used `-f target=...`
  const hasTargetFlag = /-f\s+target=[^\s]+/i.test(stageCmd);
  const suggestedProdCmd = hasTargetFlag
    ? `gh workflow run ${stageTarget.file} --ref ${ref} -f target=production`
    : `gh workflow run ${stageTarget.file} --ref ${ref}`;
  return {
    needsUpgrade: true,
    workflowFile: stageTarget.file,
    ref,
    currentProdCmd,
    suggestedProdCmd,
    reason: `Staging uses keyless GitHub Actions (${stageTarget.file}), while Production still points to a local script that may require local DB env vars.`,
  };
}

/**
 * Classifies all open PRs from `gh pr list --state open --json ...` into merge-ready,
 * pending, failed, or blocked states — 100% project-agnostic.
 *
 * @param {Array<{
 *   number?: number,
 *   title?: string,
 *   headRefName?: string,
 *   baseRefName?: string,
 *   headRefOid?: string,
 *   isDraft?: boolean,
 *   mergeable?: string,
 *   mergeStateStatus?: string,
 *   url?: string,
 *   statusCheckRollup?: Array<{ status?: string, state?: string, conclusion?: string }>,
 * }> | null | undefined} prs
 */
export function summarizeOpenPrs(prs) {
  if (!Array.isArray(prs) || prs.length === 0) return [];
  return prs
    .filter((p) => p && p.number && p.url)
    .map((p) => {
      const rawChecks = Array.isArray(p.statusCheckRollup) ? p.statusCheckRollup : [];
      // Deduplicate by check name so re-run / newer green checks supersede older failed runs
      const latestByName = new Map();
      for (const c of rawChecks) {
        const key = String(c?.name || c?.context || '').trim() || `anon-${latestByName.size}`;
        const prev = latestByName.get(key);
        if (!prev) {
          latestByName.set(key, c);
          continue;
        }
        const prevTs = Date.parse(String(prev?.completedAt || prev?.startedAt || '')) || 0;
        const curTs = Date.parse(String(c?.completedAt || c?.startedAt || '')) || 0;
        if (curTs >= prevTs) {
          latestByName.set(key, c);
        }
      }
      const checks = Array.from(latestByName.values());
      let passed = 0;
      let failed = 0;
      let pending = 0;
      for (const c of checks) {
        const conclusion = String(c?.conclusion || '').toUpperCase();
        const status = String(c?.status || '').toUpperCase();
        const st = String(c?.state || '').toUpperCase();
        if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' || conclusion === 'SKIPPED' || st === 'SUCCESS') {
          passed += 1;
        } else if (
          conclusion === 'FAILURE' ||
          conclusion === 'TIMED_OUT' ||
          conclusion === 'CANCELLED' ||
          conclusion === 'ACTION_REQUIRED' ||
          st === 'FAILURE' ||
          st === 'ERROR'
        ) {
          failed += 1;
        } else if (status === 'QUEUED' || status === 'IN_PROGRESS' || status === 'PENDING' || st === 'PENDING' || !conclusion) {
          pending += 1;
        }
      }
      const total = checks.length;
      const mergeable = String(p.mergeable || 'UNKNOWN').toUpperCase();
      const mergeState = String(p.mergeStateStatus || '').toUpperCase();
      /** @type {'ready' | 'pending' | 'failed' | 'blocked'} */
      let state = 'pending';
      let badge = 'Running';
      let canMerge = false;
      let needsUpdate = false;
      let reason = '';
      if (failed > 0) {
        state = 'failed';
        badge = 'Failed';
        reason = `${failed} check(s) failing — fix before merging.`;
      } else if (pending > 0) {
        state = 'pending';
        badge = 'Running';
        reason = `Waiting for ${pending} check(s) to finish.`;
      } else if (total === 0) {
        state = 'pending';
        badge = 'Waiting';
        reason = 'No CI checks reported yet.';
      } else if (mergeable === 'CONFLICTING') {
        state = 'blocked';
        badge = 'Conflicts';
        reason = 'Merge conflicts must be resolved before merging.';
      } else if (mergeState === 'BEHIND') {
        state = 'blocked';
        badge = 'Needs Update';
        needsUpdate = true;
        reason = `Branch is behind ${String(p.baseRefName || 'base').trim() || 'base'} — update branch before merging.`;
      } else if (mergeable !== 'MERGEABLE') {
        state = 'blocked';
        badge = 'Blocked';
        reason = `PR mergeable state is ${mergeable.toLowerCase()}.`;
      } else {
        state = 'ready';
        badge = 'Ready to Merge';
        canMerge = true;
        reason = 'All checks passed and PR is mergeable.';
      }
      return {
        number: Number(p.number),
        title: String(p.title || `PR #${p.number}`).trim(),
        headRefName: String(p.headRefName || '').trim(),
        baseRefName: String(p.baseRefName || '').trim(),
        headRefOid: String(p.headRefOid || '').trim(),
        isDraft: Boolean(p.isDraft),
        url: String(p.url || '').trim(),
        mergeable,
        mergeStateStatus: mergeState,
        passed,
        failed,
        pending,
        total,
        state,
        badge,
        canMerge,
        needsUpdate,
        reason,
      };
    });
}

/**
 * Builds safe argv for `gh pr update-branch <number>` (numeric IDs only).
 * @param {string | number} prNumber
 * @returns {{ ok: true, args: string[] } | { ok: false, error: string }}
 */
export function buildUpdatePrBranchArgs(prNumber) {
  const clean = String(prNumber ?? '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(clean)) {
    return { ok: false, error: 'Provide a numeric Pull Request number.' };
  }
  return { ok: true, args: ['pr', 'update-branch', clean] };
}

const DEFAULT_BOT_BRANCH_RE = /^(?:dependabot|renovate|github-actions|release-please|snyk|imgbot)(?:\/|-)/i;
const PROTECTED_BRANCH_NAMES = new Set(['main', 'master', 'develop', 'production', 'staging']);

/**
 * Classifies merged local branches eligible for safe cleanup, strictly protecting
 * the base branch, dirty current branch, unmerged branches, and bot-managed branches.
 *
 * @param {{
 *   localBranches?: string[],
 *   mergedBranches?: string[],
 *   baseBranch?: string,
 *   currentBranch?: string,
 *   dirtyCount?: number,
 * }} input
 * @returns {{ cleanableBranches: string[], protectedSkipped: string[] }}
 */
export function classifyStaleMergedBranches({
  localBranches = [],
  mergedBranches = [],
  baseBranch = 'main',
  currentBranch = '',
  dirtyCount = 0,
} = {}) {
  const base = String(baseBranch || 'main').trim();
  const current = String(currentBranch || '').trim();
  const mergedSet = new Set((mergedBranches || []).map((b) => String(b || '').trim()).filter(Boolean));
  /** @type {string[]} */
  const cleanableBranches = [];
  /** @type {string[]} */
  const protectedSkipped = [];
  for (const raw of localBranches || []) {
    const b = String(raw || '').trim();
    if (!b || !mergedSet.has(b)) continue;
    if (b === base || PROTECTED_BRANCH_NAMES.has(b.toLowerCase())) {
      protectedSkipped.push(b);
      continue;
    }
    if (b === current && Number(dirtyCount || 0) > 0) {
      protectedSkipped.push(b);
      continue;
    }
    if (DEFAULT_BOT_BRANCH_RE.test(b)) {
      protectedSkipped.push(b);
      continue;
    }
    cleanableBranches.push(b);
  }
  return { cleanableBranches, protectedSkipped };
}

/**
 * Summarizes GitHub Actions `jobs` (and nested `steps`) into an active step label
 * and safe, secret-free progress lines for the live Log screen.
 *
 * @param {Array<{ name?: string, status?: string, conclusion?: string, steps?: Array<{ name?: string, status?: string, conclusion?: string }> }> | null | undefined} jobs
 * @returns {{ activeStepName: string, completedSteps: number, totalSteps: number, stepLines: string[] }}
 */
export function summarizeGhRunJobs(jobs) {
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return { activeStepName: '', completedSteps: 0, totalSteps: 0, stepLines: [] };
  }
  let activeStepName = '';
  let completedSteps = 0;
  let totalSteps = 0;
  /** @type {string[]} */
  const stepLines = [];
  for (const job of jobs) {
    const jobName = String(job?.name || '').trim();
    const jobStatus = String(job?.status || '').toLowerCase();
    const steps = Array.isArray(job?.steps) ? job.steps : [];
    if (steps.length > 0) {
      for (const st of steps) {
        const name = String(st?.name || '').trim();
        if (!name) continue;
        totalSteps += 1;
        const status = String(st?.status || '').toLowerCase();
        const conclusion = String(st?.conclusion || '').toLowerCase();
        if (status === 'completed') {
          completedSteps += 1;
          const icon = conclusion === 'failure' || conclusion === 'cancelled' || conclusion === 'timed_out' ? '✕' : conclusion === 'skipped' ? '○' : '✓';
          stepLines.push(`${icon} ${name}`);
        } else if (status === 'in_progress') {
          if (!activeStepName) activeStepName = name;
          stepLines.push(`◌ ${name} (in_progress)`);
        } else {
          stepLines.push(`○ ${name} (pending)`);
        }
      }
    } else if (jobName) {
      totalSteps += 1;
      const conclusion = String(job?.conclusion || '').toLowerCase();
      if (jobStatus === 'completed') {
        completedSteps += 1;
        const icon = conclusion === 'failure' || conclusion === 'cancelled' || conclusion === 'timed_out' ? '✕' : '✓';
        stepLines.push(`${icon} ${jobName}`);
      } else if (jobStatus === 'in_progress' || jobStatus === 'queued' || jobStatus === 'waiting') {
        if (!activeStepName) activeStepName = jobName;
        stepLines.push(`◌ ${jobName} (${jobStatus})`);
      } else {
        stepLines.push(`○ ${jobName} (pending)`);
      }
    }
    if (!activeStepName && (jobStatus === 'in_progress' || jobStatus === 'queued' || jobStatus === 'waiting') && jobName) {
      activeStepName = jobName;
    }
  }
  return { activeStepName, completedSteps, totalSteps, stepLines };
}

/**
 * Formats the live deploy status pill text (`Deploying… (Run #123 · Build)`).
 *
 * @param {{ databaseId?: number | string, status?: string, activeStepName?: string } | null | undefined} run
 * @returns {string}
 */
export function formatActiveDeployPillText(run) {
  const id = String(run?.databaseId || '').trim();
  const step = String(run?.activeStepName || '').trim();
  if (id && step) return `Deploying… (Run #${id} · ${step})`;
  if (id) return `Deploying… (Run #${id})`;
  if (step) return `Deploying… (${step})`;
  return 'Deploying…';
}

/**
 * Builds safe argv for `gh run cancel <id>` (numeric IDs only).
 *
 * @param {string | number} runId
 * @returns {{ ok: true, args: string[] } | { ok: false, error: string }}
 */
export function buildCancelWorkflowRunArgs(runId) {
  const cleanId = String(runId ?? '').trim();
  if (!/^\d+$/.test(cleanId)) {
    return { ok: false, error: 'Provide a numeric GitHub Actions run ID.' };
  }
  return { ok: true, args: ['run', 'cancel', cleanId] };
}

/**
 * Computes whether a GitHub Actions deploy run is active or completed, and maps it
 * cleanly onto PipeGravity's step status (`running` | `passed` | `failed` | `cancelled`).
 *
 * @param {{ status?: string, conclusion?: string } | null | undefined} ghRun
 * @returns {'running' | 'passed' | 'failed' | 'cancelled' | 'idle'}
 */
export function mapGhDeployRunStatus(ghRun) {
  if (!ghRun || typeof ghRun !== 'object') return 'idle';
  const st = String(ghRun.status || '').toLowerCase();
  if (!st) return 'idle';
  if (st !== 'completed') return 'running';
  const conclusion = String(ghRun.conclusion || '').toLowerCase();
  if (conclusion === 'success') return 'passed';
  if (conclusion === 'cancelled') return 'cancelled';
  return 'failed';
}

/**
 * Detects whether a local-only branch's tip commit is a squash-merged copy of a PR
 * already present on `baseBranch` (different SHA, identical subject or merged `(#N)`).
 *
 * @param {string} branchSubject
 * @param {string[]} baseSubjects
 * @param {Array<number | string>} [mergedPrNumbers]
 * @returns {{ matched: boolean, reason: string, prNumber: string }}
 */
export function isSquashMergedBranchBySubject(branchSubject, baseSubjects = [], mergedPrNumbers = []) {
  const subj = String(branchSubject || '').trim();
  if (!subj) return { matched: false, reason: '', prNumber: '' };

  const prMatch = subj.match(/\(#(\d+)\)\s*$/);
  const prNum = prMatch ? prMatch[1] : '';
  const mergedSet = new Set((mergedPrNumbers || []).map((n) => String(n || '').replace(/^#/, '').trim()).filter(Boolean));
  if (prNum && mergedSet.has(prNum)) {
    return {
      matched: true,
      reason: `PR #${prNum} is already merged into base branch`,
      prNumber: prNum,
    };
  }

  const normalized = subj.toLowerCase();
  const baseList = Array.isArray(baseSubjects) ? baseSubjects : [];
  if (baseList.some((b) => String(b || '').trim().toLowerCase() === normalized)) {
    return {
      matched: true,
      reason: prNum
        ? `Commit subject matches merged PR #${prNum} on base branch`
        : 'Commit subject already exists on base branch',
      prNumber: prNum,
    };
  }
  return { matched: false, reason: '', prNumber: '' };
}

/**
 * Aggregates paginated GitHub `check-runs` API pages (from `--paginate --slurp`)
 * without requiring `jq` on the host machine.
 * @param {Array<{ check_runs?: Array<{ name?: string, status?: string, conclusion?: string | null, details_url?: string }> }>} pages
 */
export function aggregatePaginatedCheckRuns(pages) {
  /** @type {Array<{ name: string, status: string, conclusion: string, detailsUrl: string }>} */
  const runs = [];
  if (!Array.isArray(pages)) return runs;
  for (const page of pages) {
    const list = Array.isArray(page?.check_runs) ? page.check_runs : [];
    for (const r of list) {
      if (!r || typeof r !== 'object') continue;
      runs.push({
        name: String(r.name || '').trim() || 'check',
        status: String(r.status || '').trim().toLowerCase(),
        conclusion: String(r.conclusion || '').trim().toLowerCase(),
        detailsUrl: String(r.details_url || '').trim(),
      });
    }
  }
  return runs;
}

/**
 * Strict lock evaluator for "Deploy to Staging".
 * Never unlocks when base CI is missing, pending, failing, required variables are missing,
 * or another mutating step is already running in this workspace.
 * @param {{
 *   baseBranch?: string,
 *   headSha?: string,
 *   checkRuns?: Array<{ name?: string, status?: string, conclusion?: string | null, detailsUrl?: string }>,
 *   missingVars?: string[],
 *   activeProcessLabel?: string,
 * }} [input]
 */
export function resolveStagingLockState({
  baseBranch = 'main',
  headSha = '',
  checkRuns = [],
  missingVars = [],
  activeProcessLabel = '',
} = {}) {
  const base = String(baseBranch || 'main').trim() || 'main';
  const shortSha = String(headSha || '').trim().slice(0, 8);
  const shaSuffix = shortSha ? ` (${shortSha})` : '';

  if (activeProcessLabel) {
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Waiting for ${activeProcessLabel} to finish.`,
      failedCheckName: '',
      failedCheckUrl: '',
      done: 0,
      total: 0,
      running: 0,
    };
  }

  if (Array.isArray(missingVars) && missingVars.length > 0) {
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Missing required GitHub Actions variable${missingVars.length === 1 ? '' : 's'}: ${missingVars.join(', ')}`,
      failedCheckName: '',
      failedCheckUrl: '',
      done: 0,
      total: 0,
      running: 0,
    };
  }

  const list = Array.isArray(checkRuns) ? checkRuns : [];
  if (list.length === 0) {
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Waiting for ${base} CI to start…${shaSuffix}`,
      failedCheckName: '',
      failedCheckUrl: '',
      done: 0,
      total: 0,
      running: 0,
    };
  }

  const badConclusions = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);
  let done = 0;
  let running = 0;
  let failedCheck = null;
  /** @type {string[]} */
  const runningCheckNames = [];

  for (const r of list) {
    const st = String(r?.status || '').toLowerCase();
    const conc = String(r?.conclusion || '').toLowerCase();
    if (st && st !== 'completed') {
      running += 1;
      const n = String(r?.name || '').trim();
      if (n && runningCheckNames.length < 4) runningCheckNames.push(n);
    } else {
      done += 1;
      if (!failedCheck && badConclusions.has(conc)) {
        failedCheck = r;
      }
    }
  }

  if (running > 0) {
    const namesNote = runningCheckNames.length > 0 ? ` · running: ${runningCheckNames.join(', ')}` : '';
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Waiting for CI on ${base} (${done}/${list.length} checks passed${namesNote})`,
      failedCheckName: '',
      failedCheckUrl: '',
      runningCheckNames,
      done,
      total: list.length,
      running,
    };
  }

  if (failedCheck) {
    const name = String(failedCheck.name || 'check').trim();
    return {
      locked: true,
      state: /** @type {'failed'} */ ('failed'),
      reason: `Blocked — ${name} failed on ${base}`,
      failedCheckName: name,
      failedCheckUrl: String(failedCheck.detailsUrl || '').trim(),
      done,
      total: list.length,
      running: 0,
    };
  }

  return {
    locked: false,
    state: /** @type {'ready'} */ ('ready'),
    reason: `Ready to deploy${shaSuffix}`,
    failedCheckName: '',
    failedCheckUrl: '',
    done,
    total: list.length,
    running: 0,
  };
}

/**
 * Pure PR & Merge status pill formatter.
 * @param {{
 *   prNumber?: number | string,
 *   state?: 'open' | 'merging' | 'merged' | 'none',
 *   ciPassed?: boolean,
 *   done?: number,
 *   total?: number,
 *   baseBranch?: string,
 *   mergeSha?: string,
 * }} [input]
 */
export function resolvePrMergeStatusPill({
  prNumber = '',
  state = 'none',
  ciPassed = false,
  done = 0,
  total = 0,
  baseBranch = 'main',
  mergeSha = '',
} = {}) {
  const num = String(prNumber || '').replace(/^#/, '').trim();
  const labelPr = num ? `PR #${num}` : 'PR';
  const base = String(baseBranch || 'main').trim() || 'main';
  const shortSha = String(mergeSha || '').trim().slice(0, 8);

  if (state === 'merging') {
    return { tone: /** @type {'running'} */ ('running'), text: `Merging ${labelPr}…` };
  }
  if (state === 'merged') {
    return {
      tone: /** @type {'succeeded'} */ ('succeeded'),
      text: `${labelPr} merged into ${base}${shortSha ? ` (${shortSha})` : ''} ✓`,
    };
  }
  if (state === 'open') {
    if (ciPassed) {
      return { tone: /** @type {'ready'} */ ('ready'), text: `${labelPr} ready to merge ✓` };
    }
    return {
      tone: /** @type {'running'} */ ('running'),
      text: `${labelPr} open — CI running (${done}/${total})`,
    };
  }
  return { tone: /** @type {'idle'} */ ('idle'), text: '' };
}

/**
 * Builds the single workspace-scoped `activeProcess` list shown in the top "In Progress" strip.
 * @param {{
 *   pushingPr?: boolean,
 *   mergingPr?: boolean,
 *   prNumber?: number | string,
 *   baseBranch?: string,
 *   baseSha?: string,
 *   ciDone?: number,
 *   ciTotal?: number,
 *   ciRunning?: number,
 *   ciUrl?: string,
 *   stageRun?: { status?: string, url?: string, createdAt?: string, headSha?: string } | null,
 *   prodRun?: { status?: string, url?: string, createdAt?: string, headSha?: string } | null,
 *   wifRunning?: boolean,
 *   nowMs?: number,
 * }} [input]
 */
export function buildActiveProcessList({
  pushingPr = false,
  mergingPr = false,
  prNumber = '',
  baseBranch = 'main',
  baseSha = '',
  ciDone = 0,
  ciTotal = 0,
  ciRunning = 0,
  ciUrl = '',
  stageRun = null,
  prodRun = null,
  wifRunning = false,
  nowMs = Date.now(),
} = {}) {
  /** @type {Array<{ id: string, label: string, progress: string, url: string }>} */
  const items = [];
  const shortSha = String(baseSha || '').trim().slice(0, 8);
  /** @param {string | undefined} iso */
  const elapsedFor = (iso) => {
    if (!iso) return '';
    const sec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
    return Number.isFinite(sec) ? formatElapsedTimer(sec) : '';
  };

  if (pushingPr) {
    items.push({ id: 'pr_push', label: 'Pushing PR', progress: 'In progress…', url: '' });
  }
  if (mergingPr) {
    items.push({
      id: 'pr_merge',
      label: prNumber ? `Merging PR #${String(prNumber).replace(/^#/, '')}` : 'Merging PR',
      progress: 'In progress…',
      url: '',
    });
  }
  if (ciRunning > 0) {
    items.push({
      id: 'base_ci',
      label: `${baseBranch} CI${shortSha ? ` (${shortSha})` : ''}`,
      progress: `${ciDone}/${ciTotal} done`,
      url: String(ciUrl || ''),
    });
  }
  if (stageRun?.status && String(stageRun.status).toLowerCase() !== 'completed') {
    items.push({
      id: 'stage_deploy',
      label: `Staging deploy${stageRun.headSha ? ` (${String(stageRun.headSha).slice(0, 8)})` : ''}`,
      progress: elapsedFor(stageRun.createdAt) || 'Running…',
      url: String(stageRun.url || ''),
    });
  }
  if (prodRun?.status && String(prodRun.status).toLowerCase() !== 'completed') {
    items.push({
      id: 'prod_deploy',
      label: `Production deploy${prodRun.headSha ? ` (${String(prodRun.headSha).slice(0, 8)})` : ''}`,
      progress: elapsedFor(prodRun.createdAt) || 'Running…',
      url: String(prodRun.url || ''),
    });
  }
  if (wifRunning) {
    items.push({ id: 'wif_setup', label: 'Keyless WIF setup', progress: 'Running…', url: '' });
  }

  return items;
}

/**
 * Returns true when a `gcloud` error requires interactive browser re-authentication.
 * @param {string} text
 * @returns {boolean}
 */
export function isGcloudReauthError(text) {
  return /(?:Reauthentication failed|invalid_grant|cannot prompt during non-interactive execution|refresh token.*expired|Reauthentication required)/i.test(
    String(text || ''),
  );
}

const SECRET_LIKE_ENV_RE =
  /(?:_SECRET$|_SECRET_|_PASSWORD$|_PASS$|_TOKEN$|_KEY$|_APIKEY$|_CREDENTIAL|_PRIVATE|DATABASE_URL|PGPASSWORD|COOKIE_SECRET|SESSION_SECRET)/i;

/**
 * Strict guardrail: returns true for any environment variable name that looks like a secret.
 * PipeGravity never reads, displays, or asks for secret values in UI or chat.
 * @param {string} name
 * @returns {boolean}
 */
export function isSecretLikeEnvName(name) {
  const clean = String(name || '').trim().toUpperCase();
  if (!clean) return true;
  return SECRET_LIKE_ENV_RE.test(clean);
}

/**
 * Parses a failed deploy log for a missing Cloud Run env var name (never secret values).
 * @param {string} rawLog
 */
export function parseMissingCloudRunEnvVar(rawLog) {
  const clean = stripLogAnsi(rawLog);
  const patterns = [
    /ERROR:\s*Missing required env(?:\s+var)?[:\s]+([A-Z][A-Z0-9_]{2,})/i,
    /Missing required environment variable[:\s]+([A-Z][A-Z0-9_]{2,})/i,
    /\benv\s+var\s+([A-Z][A-Z0-9_]{2,})\s+(?:is\s+)?(?:missing|required|not set)\b/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m && m[1]) {
      const varName = m[1].trim().toUpperCase();
      const isSecret = isSecretLikeEnvName(varName);
      return {
        found: true,
        varName,
        isSecret,
        reason: isSecret
          ? `${varName} looks like a secret — add it directly in GitHub Settings → Secrets or Cloud Secret Manager (never in chat/UI).`
          : '',
      };
    }
  }
  return { found: false, varName: '', isSecret: false, reason: '' };
}

/**
 * Builds safe argv for `gcloud run services update --update-env-vars=<NAME>=<VALUE> --quiet`.
 * Strictly rejects secret-like names, shell metacharacters, and invalid GCP identifiers.
 * @param {{ service: string, projectId: string, region: string, name: string, value: string }} input
 */
export function buildCloudRunUpdateEnvArgs({ service, projectId, region, name, value }) {
  const cleanService = String(service || '').trim();
  const cleanProject = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanName = String(name || '').trim().toUpperCase();
  const cleanVal = String(value ?? '');

  if (!/^[a-z][a-z0-9-]{0,62}$/.test(cleanService)) {
    return { ok: false, args: [], error: 'Invalid Cloud Run service name.' };
  }
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(cleanProject)) {
    return { ok: false, args: [], error: 'Invalid Google Cloud project ID.' };
  }
  if (!/^[a-z]+-[a-z0-9]+\d+$/.test(cleanRegion)) {
    return { ok: false, args: [], error: 'Invalid Google Cloud region.' };
  }
  if (!/^[A-Z][A-Z0-9_]{1,127}$/.test(cleanName)) {
    return { ok: false, args: [], error: 'Invalid environment variable name.' };
  }
  if (isSecretLikeEnvName(cleanName)) {
    return {
      ok: false,
      args: [],
      error: `Refusing to set secret-like variable "${cleanName}" in UI — use GitHub Settings → Secrets or Cloud Secret Manager.`,
    };
  }
  if (/[\r\n]/.test(cleanVal)) {
    return { ok: false, args: [], error: 'Env var value cannot contain newlines.' };
  }
  return {
    ok: true,
    error: '',
    args: [
      'run',
      'services',
      'update',
      cleanService,
      `--project=${cleanProject}`,
      `--region=${cleanRegion}`,
      `--update-env-vars=${cleanName}=${cleanVal}`,
      '--quiet',
    ],
  };
}

const STAGE_SUFFIX_RE = /-(stage|staging|preview|dev)$/i;

/**
 * Generically suggests a Staging + Production pair from discovered Cloud Run services.
 * Works for any project naming scheme (e.g. `app-stage` + `app`, `web-staging` + `web`).
 * @param {Array<{ name?: string, url?: string, region?: string }>} services
 */
export function suggestStageAndProdServices(services) {
  const list = Array.isArray(services) ? services.filter((s) => s && s.name) : [];
  if (list.length === 0) return { stage: null, prod: null, hasSuggestion: false };

  const byName = new Map(list.map((s) => [String(s.name).trim(), s]));
  for (const svc of list) {
    const name = String(svc.name || '').trim();
    const m = name.match(STAGE_SUFFIX_RE);
    if (m) {
      const baseName = name.slice(0, -m[0].length);
      if (baseName && byName.has(baseName)) {
        return { stage: svc, prod: byName.get(baseName) || null, hasSuggestion: true };
      }
      return { stage: svc, prod: null, hasSuggestion: true };
    }
  }
  return { stage: null, prod: list[0] || null, hasSuggestion: false };
}

/**
 * Extracts strictly non-secret dependency metadata from `gcloud run services describe --format=json`.
 * Never reads or returns `valueFrom.secretKeyRef` or secret-like env var values.
 * @param {string | Record<string, any>} rawJson
 */
export function parseCloudRunServiceTrace(rawJson) {
  try {
    const obj = typeof rawJson === 'string' ? JSON.parse(rawJson || '{}') : rawJson || {};
    const meta = obj.metadata || {};
    const tmpl = obj.spec?.template || {};
    const tmplMeta = tmpl.metadata || {};
    const tmplSpec = tmpl.spec || {};
    const annotations = tmplMeta.annotations || {};
    const container = Array.isArray(tmplSpec.containers) && tmplSpec.containers[0] ? tmplSpec.containers[0] : {};
    const rawSql = String(annotations['run.googleapis.com/cloudsql-instances'] || '').trim();
    const cloudSqlInstances = rawSql
      ? rawSql
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    let databaseName = '';
    const envList = Array.isArray(container.env) ? container.env : [];
    for (const entry of envList) {
      const k = String(entry?.name || '').trim().toUpperCase();
      if (!k || entry?.valueFrom) continue; // never follow secretKeyRef
      if (isSecretLikeEnvName(k)) continue;
      if (k === 'PGDATABASE' || k === 'DB_NAME' || k === 'POSTGRES_DB') {
        databaseName = String(entry?.value || '').trim();
        break;
      }
    }

    const fullImage = String(container.image || '').trim();
    const imageTag = fullImage.includes(':') ? fullImage.split(':').pop() || '' : fullImage.slice(-12);
      return {
      ok: true,
      service: String(meta.name || '').trim(),
      url: String(obj.status?.url || '').trim(),
      region: String(meta.labels?.['cloud.googleapis.com/location'] || '').trim(),
      runtimeServiceAccount: String(tmplSpec.serviceAccountName || '').trim(),
      cloudSqlInstances,
      databaseName,
      imageTag,
    };
  } catch {
    return {
      ok: false,
      service: '',
      url: '',
      region: '',
      runtimeServiceAccount: '',
      cloudSqlInstances: [],
      databaseName: '',
      imageTag: '',
    };
  }
}

const AGGREGATOR_CHECK_RE = /\b(?:gate|all checks|ci summary|required checks|merge gate|status check)\b/i;

/**
 * Groups CI checks into summary counts and separates real failing checks from
 * downstream wrapper/aggregator checks so users see only the actual root cause.
 * @param {Array<{ name?: string, status?: string, conclusion?: string | null, detailsUrl?: string }>} checks
 */
export function groupCiChecksByRootCause(checks) {
  const list = Array.isArray(checks) ? checks : [];
  let passed = 0;
  let running = 0;
  /** @type {Array<{ name: string, status: string, conclusion: string, detailsUrl: string }>} */
  const rawFailures = [];
  const badConclusions = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);

  for (const c of list) {
    const st = String(c?.status || '').toLowerCase();
    const conc = String(c?.conclusion || '').toLowerCase();
    if (st && st !== 'completed') {
      running += 1;
    } else if (badConclusions.has(conc)) {
      rawFailures.push({
        name: String(c?.name || 'check').trim(),
        status: st,
        conclusion: conc,
        detailsUrl: String(c?.detailsUrl || '').trim(),
      });
    } else {
      passed += 1;
    }
  }

  const realFailures = rawFailures.filter((f) => !AGGREGATOR_CHECK_RE.test(f.name));
  const aggregatorFailures = rawFailures.filter((f) => AGGREGATOR_CHECK_RE.test(f.name));
  const displayFailures = realFailures.length > 0 ? realFailures : rawFailures;

  return {
    passed,
    failed: displayFailures.length,
    running,
    total: list.length,
    realFailures: displayFailures,
    aggregatorFailures: realFailures.length > 0 ? aggregatorFailures : [],
  };
}

/**
 * Builds safe argv for `gh run rerun <id> --failed` so green jobs are never re-run.
 * @param {string | number} runId
 */
export function buildRerunFailedArgs(runId) {
  const cleanId = String(runId ?? '').trim();
  if (!/^\d+$/.test(cleanId)) {
    return { ok: false, args: [], error: 'Provide a numeric GitHub Actions run ID.' };
  }
  return { ok: true, error: '', args: ['run', 'rerun', cleanId, '--failed'] };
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
export const CI_CHECK_CATALOG = [
  { id: 'lint', label: 'Lint', cost: 'Fast · ~10s', description: 'Code and style checks.' },
  { id: 'format', label: 'Code format', cost: 'Fast · ~5s', description: 'Checks formatter drift (Prettier, Ruff, gofmt).' },
  { id: 'typecheck', label: 'Typecheck', cost: 'Fast · ~15s', description: 'Static type checks.' },
  { id: 'test', label: 'Unit tests', cost: 'Fast · ~30s', description: 'Core logic verification.' },
  { id: 'coverage', label: 'Test coverage', cost: 'Fast · +~10s', description: 'Prevents unit-test coverage regressions.' },
  { id: 'build', label: 'Build', cost: 'Medium · ~45s', description: 'Production bundle compile check.' },
  { id: 'bundle', label: 'Bundle budget', cost: 'Fast · ~5s', description: 'Catches oversized JS/CSS bundle regressions.' },
  { id: 'dead_code', label: 'Dead code / unused deps', cost: 'Fast · ~10s', description: 'Flags unused files, exports, and dependencies.' },
  { id: 'sast', label: 'Static security scan (SAST)', cost: 'Medium · ~30–60s', description: 'Catches unsafe patterns (eval, injection, XSS).' },
  { id: 'i18n', label: 'Localization / i18n keys', cost: 'Fast · ~5s', description: 'Checks locale JSON files have matching keys.' },
  { id: 'audit', label: 'Dependency audit', cost: 'Medium · ~20s', description: 'Known vulnerability check.' },
  { id: 'db', label: 'Database schema & tests', cost: 'Medium · ~30–90s', description: 'Validates migrations, schema sync, and DB tests.' },
  { id: 'smoke', label: 'Browser smoke / E2E', cost: 'Heavy · ~2–4m', description: 'Optional end-to-end check.' },
];

const CI_CHECK_COMMAND_KEY = {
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

const CI_HEAVY_CHECK_IDS = new Set(['db', 'sast', 'smoke']);

/**
 * Recommends default CI checks strictly from the commands detected in the workspace.
 * Fast/essential detected checks are pre-selected (secret scanning is enforced natively
 * via GitHub Secret Scanning + Push Protection in baseline repo settings).
 * Heavy detected checks stay unchecked in an optional section, and checks with no
 * detected script are grouped separately as `missing`.
 *
 * @param {Record<string, string | undefined> | null | undefined} commands
 * @returns {{ recommended: string[], optionalHeavy: string[], missing: string[] }}
 */
export function recommendDefaultCiChecks(commands) {
  const cmds = commands && typeof commands === 'object' ? commands : {};
  const recommended = [];
  const optionalHeavy = [];
  const missing = [];
  for (const chk of CI_CHECK_CATALOG) {
    const key = CI_CHECK_COMMAND_KEY[chk.id];
    const hasCmd = Boolean(key && cmds[key] && String(cmds[key]).trim());
    if (!hasCmd) {
      missing.push(chk.id);
    } else if (CI_HEAVY_CHECK_IDS.has(chk.id)) {
      optionalHeavy.push(chk.id);
    } else {
      recommended.push(chk.id);
    }
  }
  return { recommended, optionalHeavy, missing };
}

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

/**
 * Builds a pre-filled public GitHub Issue URL so any user — even outside the
 * repository team with no collaborator access or write token — can submit a
 * redacted report via their browser.
 *
 * @param {{
 *   repo?: string,
 *   title?: string,
 *   body?: string,
 *   labels?: string[],
 * }} [input]
 * @returns {string}
 */
export function buildPublicIssueUrl(input = {}) {
  const repo = String(input?.repo || 'rbaccaro/pipegravity')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const title = String(input?.title || '').trim().slice(0, 140);
  const body = String(input?.body || '').trim().slice(0, 3500);
  const labels = Array.isArray(input?.labels)
    ? input.labels.map((l) => String(l || '').trim()).filter(Boolean).join(',')
    : 'bug,needs-triage';
  const params = new URLSearchParams();
  if (title) params.set('title', title);
  if (body) params.set('body', body);
  if (labels) params.set('labels', labels);
  return `https://github.com/${repo}/issues/new?${params.toString()}`;
}
