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
 * Extracts the exact failing job name, step name, and error line(s) from
 * `gh run view <id> --log-failed` output without leaking unrelated noise.
 * Handles GitHub Actions tab-separated `<job>\t<step>\t<timestamp> <message>` lines.
 * @param {string} rawLog
 */
export function parseGhFailedRunLog(rawLog) {
  const lines = String(rawLog || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  let jobName = '';
  let stepName = '';
  /** @type {string[]} */
  const errorLines = [];
  /** @type {string[]} */
  const fallbackLines = [];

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
    // Strip leading ISO timestamp if present
    msg = msg.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, '').trim();
    if (!msg) continue;
    // Ignore harmless shell cleanup / teardown markers
    if (/^##\[(group|endgroup|command)\]/i.test(msg)) continue;
    if (/^Post job cleanup/i.test(s)) continue;
    if (/57P01|terminating connection due to administrator command/i.test(msg)) continue;

    if (!jobName && j) jobName = j;
    if (!stepName && s) stepName = s;

    const isErrorLine =
      /##\[error\]/i.test(msg) ||
      /\b(error|failed|failure|fatal|exception|not found|denied|missing|exit code [1-9])\b/i.test(msg);

    if (isErrorLine) {
      if (j) jobName = j;
      if (s) stepName = s;
      const cleaned = msg.replace(/^##\[error\]\s*/i, '').trim();
      if (cleaned && !errorLines.includes(cleaned)) {
        errorLines.push(cleaned);
      }
    } else {
      fallbackLines.push(msg);
    }
  }

  const picked = (errorLines.length > 0 ? errorLines : fallbackLines.slice(-3)).slice(0, 10);
  const summary = picked[0] || lines.slice(-1)[0] || 'Workflow run failed (no error lines extracted).';
  return { jobName, stepName, errorLines: picked, summary };
}

/**
 * Builds the structured "Fix in Chat" prompt for a failed GitHub Actions CI or Deploy run.
 * Includes run metadata, failing step/error lines, re-trigger instructions, and strict safety boundaries.
 * Never includes or requests secret values.
 * @param {{
 *   workflowName?: string,
 *   runId?: string | number,
 *   runUrl?: string,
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
  jobName = '',
  stepName = '',
  errorLines = [],
  fastCheck = '',
  missingSecrets = [],
  secretsSettingsUrl = '',
} = {}) {
  const cleanId = String(runId || '').trim();
  const cleanUrl = String(runUrl || '').trim();
  const headerLines = [
    `GitHub Actions run failed — please fix the root cause and re-trigger.`,
    `- **Workflow:** ${workflowName || 'workflow'}`,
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
    ? `Run \`${fastCheck}\` after code edits`
    : 'Run the repo’s configured fast check after code edits';

  return `${headerLines.join('\n')}${errBlock}${secretNotice}

### Required Steps
1. Read and follow \`AGENTS.md\` and matching \`.agents/skills/*/SKILL.md\` before editing.
2. Fix the root cause. **NEVER read, print, or ask for secret values in chat** — if a secret is missing, stop and link the user to GitHub Settings → Secrets and variables → Actions.
3. ${checkInstruction}, commit and push to the branch (if code changed), and **re-trigger the failed workflow/job** (${rerunCmd} once prerequisites exist).
4. **STOP and ask for explicit owner approval** before modifying security approvals, hash-pinned baselines, RLS policies, coverage thresholds, or lint/TS rules.`;
}

/**
 * Pure check deciding whether the Publish popover should auto-poll GitHub Actions status.
 * Returns true only while a Staging/Production run is queued/in_progress/waiting or PR checks are pending.
 * @param {{
 *   stageRun?: { status?: string, conclusion?: string } | null,
 *   prodRun?: { status?: string, conclusion?: string } | null,
 *   ci?: { pending?: number } | null,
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
  if (Number(status.ci?.pending || 0) > 0) return true;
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
